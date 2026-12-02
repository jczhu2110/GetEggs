"""Core check-in runner: jitter, idempotency, circuit breaker, locking, and notifications."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import random
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Optional

from geteggs.core.config import get_lock_path, get_timezone, today_biz_date
from geteggs.core.lock import RunLockBusyError, acquire_run_lock
from geteggs.core.models import (
    CheckinResult,
    CheckinStatus,
    GlobalSettings,
    LogEvent,
    ProviderAccount,
    ProviderConfig,
    RunSummary,
    TriggerType,
    utc_now_iso,
)
from geteggs.core.storage import Storage
from geteggs.notifiers.base import BaseNotifier
from geteggs.notifiers.windows_toast import WindowsToastNotifier
from geteggs.providers.base import BaseProvider
from geteggs.providers.registry import get_provider, list_providers

EventSink = Callable[[LogEvent], None]
PROVIDER_TIMEOUT_SECONDS = 90.0


@dataclass
class _ExecutionTarget:
    provider: BaseProvider
    config: ProviderConfig
    account: Optional[ProviderAccount] = None

    @property
    def account_id(self) -> str:
        return self.account.account_id if self.account else ""

    @property
    def account_name(self) -> str:
        return self.account.name if self.account else ""

    @property
    def display_name(self) -> str:
        if self.account:
            return f"{self.provider.display_name} · {self.account.name}"
        return self.provider.display_name

    @property
    def dedup_target(self) -> str:
        if self.account_id:
            return f"{self.provider.id}:{self.account_id}"
        return self.provider.id


class CheckinRunner:
    """Orchestrates check-in execution across providers with persistence and notifications."""

    def __init__(
        self,
        storage: Optional[Storage] = None,
        notifier: Optional[BaseNotifier] = None,
        lock_path: Optional[Path] = None,
        provider_timeout_seconds: float = PROVIDER_TIMEOUT_SECONDS,
    ) -> None:
        self.storage = storage or Storage()
        self.notifier = notifier or WindowsToastNotifier()
        self.lock_path = lock_path or get_lock_path()
        self.provider_timeout_seconds = provider_timeout_seconds

    @staticmethod
    def _is_before_earliest(earliest_hhmm: str, tz_name: str) -> bool:
        if not earliest_hhmm or earliest_hhmm == "00:00":
            return False
        try:
            hour, minute = (int(x) for x in earliest_hhmm.split(":", 1))
        except ValueError:
            return False
        now = datetime.now(get_timezone(tz_name))
        return (now.hour, now.minute) < (hour, minute)

    @staticmethod
    def _effective_jitter_minutes(
        cfg: ProviderConfig, settings: GlobalSettings
    ) -> int:
        if cfg.extra.get("jitter_override"):
            return max(0, cfg.jitter_minutes)
        return max(0, settings.jitter_minutes)

    @staticmethod
    def _resolve_account_interval_seconds(cfg: ProviderConfig) -> float:
        raw = cfg.extra.get("account_interval_seconds")
        if raw is None or raw == "":
            return random.uniform(3.0, 8.0)
        try:
            val = int(raw)
        except (TypeError, ValueError):
            return random.uniform(3.0, 8.0)
        val = max(0, min(60, val))
        if val == 0:
            return 0.0
        return random.uniform(max(1.0, float(val - 2)), float(val + 3))

    @staticmethod
    def estimate_task_timeout_minutes(
        settings: GlobalSettings,
        configs: list[ProviderConfig],
        account_counts: Optional[dict[str, int]] = None,
    ) -> int:
        """Bound scheduled runtime by the parallel max jitter window plus execution budget."""
        enabled_configs = [cfg for cfg in configs if cfg.enabled]
        max_jitter = max(
            (
                CheckinRunner._effective_jitter_minutes(cfg, settings)
                for cfg in enabled_configs
            ),
            default=0,
        )
        total_units = sum(
            max(1, account_counts.get(cfg.provider_id, 1)) if account_counts else 1
            for cfg in enabled_configs
        )
        # Jitter offsets run on an overlapping timeline rather than summing serially.
        # Reserve ~2 minutes per enabled execution unit (90s timeout + interval + overhead) plus buffer.
        exec_budget = max(5, total_units * 2 + 5)
        return max(15, min(1440, max_jitter + exec_budget))

    def _maybe_run_maintenance(
        self, settings: GlobalSettings, emit: Callable[[str, str], None]
    ) -> None:
        try:
            cleanup_due, vacuum_due = self.storage.maintenance_due(settings)
            if not cleanup_due:
                return
            result = self.storage.run_maintenance(
                settings, vacuum=vacuum_due, backup=True
            )
            deleted = result.get("deleted", {})
            changed = ", ".join(
                f"{key}={value}" for key, value in deleted.items() if value
            )
            message = "自动维护完成"
            if changed:
                message += f"：{changed}"
            if result.get("backup"):
                message += f"；备份：{result['backup']}"
            if result.get("vacuum_error"):
                message += f"；VACUUM 失败：{result['vacuum_error']}"
            emit("info", message)
        except Exception as exc:  # noqa: BLE001
            emit("warning", f"自动维护失败：{exc}")

    def _notify_for_results(
        self,
        results: list[CheckinResult],
        biz_date: str,
        *,
        notify: bool,
        dry_run: bool,
    ) -> None:
        if not notify or dry_run or not results:
            return

        settings = self.storage.get_settings()
        if not settings.notify_toast_enabled:
            return

        success_items = [r for r in results if r.status == CheckinStatus.SUCCESS]
        already_items = [
            r
            for r in results
            if r.status == CheckinStatus.ALREADY_DONE and r.biz_date == biz_date
        ]
        action_items = [r for r in results if r.status.requires_user_action]
        failed_items = [r for r in results if r.status == CheckinStatus.FAILED]

        def _target_key(item: CheckinResult) -> str:
            return (
                f"{item.provider_id}:{item.account_id}"
                if item.account_id
                else item.provider_id
            )

        def _format_summary_lines(
            items: list[CheckinResult], suffix: str
        ) -> list[str]:
            if len(items) <= 3:
                return [f"{r.display_name} {suffix}" for r in items]
            by_provider: dict[str, list[CheckinResult]] = {}
            for item in items:
                by_provider.setdefault(item.provider_id, []).append(item)
            lines: list[str] = []
            for group in by_provider.values():
                if len(group) > 1 and all(g.account_id for g in group):
                    base_name = group[0].display_name.split(" · ", 1)[0]
                    lines.append(f"{base_name} {len(group)} 个账号{suffix}")
                else:
                    lines.extend(f"{r.display_name} {suffix}" for r in group)
            return lines

        # Action-required alerts are deduplicated once per target/status/day so users aren't spammed.
        for item in action_items:
            dedup_key = f"alert:{_target_key(item)}:{item.status.value}"
            if self.storage.was_notified_today(dedup_key, biz_date):
                continue
            title = f"{item.display_name} 需要手动处理"
            ok, err = self.notifier.send(title, item.message, level="warning")
            self.storage.save_notification(
                channel=self.notifier.channel_id,
                level="warning",
                title=title,
                message=item.message,
                success=ok,
                biz_date=biz_date,
                dedup_key=dedup_key,
                error_message=err,
            )

        def _send_once(
            dedup_key: str, title: str, body: str, level: str
        ) -> None:
            if self.storage.was_notified_today(dedup_key, biz_date):
                return
            ok, err = self.notifier.send(title, body, level=level)
            self.storage.save_notification(
                channel=self.notifier.channel_id,
                level=level,
                title=title,
                message=body,
                success=ok,
                biz_date=biz_date,
                dedup_key=dedup_key,
                error_message=err,
            )

        if success_items:
            lines = _format_summary_lines(success_items, "签到成功")
            # 业务日可能不同于批次日期（例如补领上一周期），纳入去重键避免
            # 吞掉同一天后续新业务日的成功通知。
            provider_key = ",".join(
                sorted({f"{_target_key(r)}@{r.biz_date}" for r in success_items})
            )
            _send_once(
                f"daily_success:{biz_date}:{provider_key}",
                "GetEggs 今日签到完成",
                "；".join(lines),
                "info",
            )

        if failed_items:
            provider_key = ",".join(sorted({_target_key(r) for r in failed_items}))
            _send_once(
                f"daily_failure:{biz_date}:{provider_key}",
                "GetEggs 签到异常",
                "；".join(f"{r.display_name}: {r.message}" for r in failed_items),
                "error",
            )

        if (
            not success_items
            and not failed_items
            and already_items
            and settings.notify_on_already_done
        ):
            lines = _format_summary_lines(already_items, "今日已签")
            provider_key = ",".join(sorted({_target_key(r) for r in already_items}))
            _send_once(
                f"daily_already:{biz_date}:{provider_key}",
                "GetEggs 今日状态",
                "；".join(lines),
                "info",
            )

    @asynccontextmanager
    async def _acquire_run_lock_async(
        self,
        *,
        wait_timeout: float = 0.0,
        poll_interval: float = 0.5,
    ) -> AsyncIterator[None]:
        """Acquire the run lock, optionally waiting briefly if another run is finishing."""
        deadline = time.monotonic() + max(0.0, wait_timeout)
        while True:
            ctx = acquire_run_lock(self.lock_path)
            try:
                ctx.__enter__()
            except RunLockBusyError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise
                await asyncio.sleep(min(poll_interval, remaining))
                continue
            try:
                yield
            finally:
                ctx.__exit__(None, None, None)
            return

    def _safe_mark_stale_runs(
        self, settings: GlobalSettings, *, exclude_run_id: Optional[str] = None
    ) -> None:
        try:
            self.storage.mark_stale_runs(settings, exclude_run_id=exclude_run_id)
        except Exception:  # noqa: BLE001
            pass

    @staticmethod
    def _should_skip_before_earliest(
        cfg: ProviderConfig,
        settings: GlobalSettings,
        *,
        missed_only: bool,
        trigger_type: TriggerType,
    ) -> bool:
        return (
            missed_only
            and trigger_type in (TriggerType.SCHEDULED, TriggerType.MISSED_CATCHUP)
            and CheckinRunner._is_before_earliest(cfg.earliest_time, settings.timezone)
        )

    def _expand_targets(
        self,
        provider: BaseProvider,
        cfg: ProviderConfig,
        *,
        account_ids: Optional[list[str]],
        emit: Callable[..., None],
    ) -> list[_ExecutionTarget]:
        if getattr(provider, "supports_multi_account", False):
            accounts = self.storage.list_provider_accounts(provider.id)
            if accounts:
                if account_ids:
                    wanted = set(account_ids)
                    selected = [acc for acc in accounts if acc.account_id in wanted]
                    return [_ExecutionTarget(provider, cfg, acc) for acc in selected]
                enabled_accounts = [acc for acc in accounts if acc.enabled]
                if not enabled_accounts:
                    emit(
                        "info",
                        f"{provider.display_name} 的多账号均已停用，本次跳过。",
                        provider.id,
                    )
                    return []
                return [_ExecutionTarget(provider, cfg, acc) for acc in enabled_accounts]
        if account_ids:
            return []
        return [_ExecutionTarget(provider, cfg, None)]

    async def _execute_target(
        self,
        target: _ExecutionTarget,
        settings: GlobalSettings,
        *,
        actual_run_id: str,
        missed_only: bool,
        dry_run: bool,
        emit: Callable[..., None],
    ) -> tuple[CheckinResult, bool]:
        """Execute a single provider/account target; return (result, hit_remote)."""
        provider = target.provider
        cfg = target.config
        account = target.account
        provider_started = time.perf_counter()
        provider_biz_date = provider.business_date(cfg, settings.timezone)
        msg_prefix = f"[{target.account_name}] " if target.account_name else ""
        try:
            existing = self.storage.get_today_completed_record(
                provider.id, provider_biz_date, account_id=target.account_id
            )
            if existing and missed_only:
                emit(
                    "info",
                    f"{target.display_name} 本业务日（{provider_biz_date}）已有完成记录，跳过执行。",
                    provider.id,
                    target.account_id,
                    target.account_name,
                )
                return (
                    CheckinResult(
                        provider_id=provider.id,
                        display_name=target.display_name,
                        status=CheckinStatus.ALREADY_DONE,
                        message="本业务日已完成签到（本地账本缓存命中）。",
                        biz_date=provider_biz_date,
                        account_id=target.account_id,
                        account_name=target.account_name,
                        dry_run=dry_run,
                    ),
                    False,
                )

            emit(
                "info",
                f"开始执行 {target.display_name} 签到...",
                provider.id,
                target.account_id,
                target.account_name,
            )

            def _provider_log(
                level: str,
                msg: str,
                pid: str = provider.id,
                aid: str = target.account_id,
                aname: str = target.account_name,
            ) -> None:
                emit(level, f"{msg_prefix}{msg}", pid, aid, aname)

            checkin_kwargs: dict[str, Any] = {
                "dry_run": dry_run,
                "log": _provider_log,
            }
            if account is not None:
                checkin_kwargs["account"] = account

            try:
                result = await asyncio.wait_for(
                    provider.checkin(cfg, provider_biz_date, **checkin_kwargs),
                    timeout=self.provider_timeout_seconds,
                )
            except asyncio.TimeoutError:
                result = CheckinResult(
                    provider_id=provider.id,
                    display_name=target.display_name,
                    status=CheckinStatus.FAILED,
                    message=(
                        f"{target.display_name} 执行超时"
                        f"（超过 {self.provider_timeout_seconds:g} 秒），"
                        "已跳过本次签到。"
                    ),
                    biz_date=provider_biz_date,
                    account_id=target.account_id,
                    account_name=target.account_name,
                    duration_ms=int((time.perf_counter() - provider_started) * 1000),
                    dry_run=dry_run,
                    raw_error_type="ProviderTimeout",
                )

            if account is not None and (
                result.account_id != target.account_id
                or result.account_name != target.account_name
                or result.display_name != target.display_name
            ):
                result = result.model_copy(
                    update={
                        "account_id": target.account_id,
                        "account_name": target.account_name,
                        "display_name": target.display_name,
                    }
                )

            self.storage.save_checkin_result(actual_run_id, result)

            lvl = "info" if result.status.is_done_for_today else "warning"
            emit(
                lvl,
                f"{msg_prefix}{result.message}",
                provider.id,
                target.account_id,
                target.account_name,
            )

            if (
                not dry_run
                and result.status.requires_user_action
                and result.raw_error_type != "ActivityInactive"
            ):
                streak_fail = self.storage.count_consecutive_failures(
                    provider.id, account_id=target.account_id
                )
                if streak_fail >= 2:
                    advice = (
                        "建议检查配置或活动状态。"
                        if result.status == CheckinStatus.UNAVAILABLE
                        else "建议打开客户端或重新授权检查登录态。"
                    )
                    emit(
                        "warning",
                        f"{target.display_name} 已连续 {streak_fail} 次需要人工处理，{advice}",
                        provider.id,
                        target.account_id,
                        target.account_name,
                    )
            return result, True
        except Exception as exc:  # noqa: BLE001
            duration_ms = int((time.perf_counter() - provider_started) * 1000)
            result = CheckinResult(
                provider_id=provider.id,
                display_name=target.display_name,
                status=CheckinStatus.FAILED,
                message=f"{target.display_name} 适配器执行异常：{exc}",
                biz_date=provider_biz_date,
                account_id=target.account_id,
                account_name=target.account_name,
                duration_ms=duration_ms,
                dry_run=dry_run,
                raw_error_type=type(exc).__name__,
            )
            try:
                self.storage.save_checkin_result(actual_run_id, result)
            except Exception:  # noqa: BLE001
                pass
            emit(
                "error",
                result.message,
                provider.id,
                target.account_id,
                target.account_name,
            )
            return result, True

    async def run(
        self,
        *,
        provider_ids: Optional[list[str]] = None,
        account_ids: Optional[list[str]] = None,
        trigger_type: TriggerType = TriggerType.MANUAL_CLI,
        missed_only: bool = False,
        apply_jitter: bool = False,
        notify: bool = True,
        dry_run: bool = False,
        event_sink: Optional[EventSink] = None,
        run_id: Optional[str] = None,
        providers_override: Optional[list[BaseProvider]] = None,
    ) -> RunSummary:
        """Execute check-ins for selected providers with lock-free dry-run and lock-free jitter waits."""
        settings = self.storage.get_settings()
        actual_run_id = run_id or uuid.uuid4().hex[:12]
        started_at = utc_now_iso()

        if providers_override is not None:
            targets = providers_override
        elif provider_ids:
            targets = [get_provider(pid) for pid in provider_ids]
        else:
            targets = list_providers()

        results: list[CheckinResult] = []

        def emit(
            level: str,
            message: str,
            provider_id: Optional[str] = None,
            account_id: str = "",
            account_name: str = "",
        ) -> None:
            event = LogEvent(
                level=level,
                provider_id=provider_id,
                account_id=account_id,
                account_name=account_name,
                message=message,
            )
            try:
                self.storage.save_log_event(actual_run_id, event)
            except Exception:  # noqa: BLE001
                pass
            if event_sink:
                event_sink(event)

        async def _run_batch_inline() -> None:
            self.storage.record_run_start(actual_run_id, trigger_type)
            try:
                last_remote_provider_id: Optional[str] = None
                for provider in targets:
                    try:
                        cfg = self.storage.get_provider_config(provider.id)
                    except Exception as exc:  # noqa: BLE001
                        display_name = getattr(provider, "display_name", provider.id)
                        result = CheckinResult(
                            provider_id=provider.id,
                            display_name=display_name,
                            status=CheckinStatus.FAILED,
                            message=f"{display_name} 读取配置异常：{exc}",
                            biz_date=today_biz_date(settings.timezone),
                            dry_run=dry_run,
                            raw_error_type=type(exc).__name__,
                        )
                        try:
                            self.storage.save_checkin_result(actual_run_id, result)
                        except Exception:  # noqa: BLE001
                            pass
                        results.append(result)
                        emit("error", result.message, provider.id)
                        continue

                    if not cfg.enabled and not provider_ids and not account_ids:
                        emit(
                            "info",
                            f"跳过已禁用的插件 {provider.display_name}。",
                            provider.id,
                        )
                        continue

                    if self._should_skip_before_earliest(
                        cfg,
                        settings,
                        missed_only=missed_only,
                        trigger_type=trigger_type,
                    ):
                        emit(
                            "info",
                            f"{provider.display_name} 尚未到达最早可执行时间 {cfg.earliest_time}，本次跳过。",
                            provider.id,
                        )
                        continue

                    exec_targets = self._expand_targets(
                        provider, cfg, account_ids=account_ids, emit=emit
                    )
                    for target in exec_targets:
                        if not dry_run and last_remote_provider_id == provider.id:
                            biz_date = provider.business_date(cfg, settings.timezone)
                            already_cached = bool(
                                missed_only
                                and self.storage.get_today_completed_record(
                                    provider.id, biz_date, account_id=target.account_id
                                )
                            )
                            if not already_cached:
                                interval = self._resolve_account_interval_seconds(cfg)
                                if interval > 0:
                                    emit(
                                        "info",
                                        f"等待 {interval:.1f} 秒后继续执行下一个账号...",
                                        provider.id,
                                        target.account_id,
                                        target.account_name,
                                    )
                                    await asyncio.sleep(interval)

                        result, hit_remote = await self._execute_target(
                            target,
                            settings,
                            actual_run_id=actual_run_id,
                            missed_only=missed_only,
                            dry_run=dry_run,
                            emit=emit,
                        )
                        results.append(result)
                        if hit_remote:
                            last_remote_provider_id = provider.id

                notify_biz_date = today_biz_date(settings.timezone)
                self._notify_for_results(
                    results, notify_biz_date, notify=notify, dry_run=dry_run
                )
                self.storage.record_run_finish(actual_run_id, "completed")
                if not dry_run:
                    self._maybe_run_maintenance(settings, emit)
            except asyncio.CancelledError:
                self.storage.record_run_finish(actual_run_id, "interrupted")
                raise
            except Exception:
                self.storage.record_run_finish(actual_run_id, "error")
                raise

        if dry_run:
            # Read-only preflight does not mutate remote state or run maintenance,
            # so it never blocks or gets blocked by the execution lock.
            await _run_batch_inline()
        elif not apply_jitter:
            with acquire_run_lock(self.lock_path):
                self._safe_mark_stale_runs(settings)
                await _run_batch_inline()
        else:
            # Scheduled jittered runs compute overlapping offsets and sleep WITHOUT
            # holding runner.lock so manual check-ins and UI actions stay responsive.
            self.storage.record_run_start(actual_run_id, trigger_type)
            try:
                scheduled_items: list[tuple[float, int, int, _ExecutionTarget, float]] = []
                for idx, provider in enumerate(targets):
                    try:
                        cfg = self.storage.get_provider_config(provider.id)
                        provider_biz_date = provider.business_date(
                            cfg, settings.timezone
                        )
                    except Exception as exc:  # noqa: BLE001
                        display_name = getattr(provider, "display_name", provider.id)
                        result = CheckinResult(
                            provider_id=provider.id,
                            display_name=display_name,
                            status=CheckinStatus.FAILED,
                            message=f"{display_name} 读取配置异常：{exc}",
                            biz_date=today_biz_date(settings.timezone),
                            dry_run=False,
                            raw_error_type=type(exc).__name__,
                        )
                        try:
                            self.storage.save_checkin_result(actual_run_id, result)
                        except Exception:  # noqa: BLE001
                            pass
                        results.append(result)
                        emit("error", result.message, provider.id)
                        continue

                    if not cfg.enabled and not provider_ids and not account_ids:
                        emit(
                            "info",
                            f"跳过已禁用的插件 {provider.display_name}。",
                            provider.id,
                        )
                        continue

                    if self._should_skip_before_earliest(
                        cfg,
                        settings,
                        missed_only=missed_only,
                        trigger_type=trigger_type,
                    ):
                        emit(
                            "info",
                            f"{provider.display_name} 尚未到达最早可执行时间 {cfg.earliest_time}，本次跳过。",
                            provider.id,
                        )
                        continue

                    exec_targets = self._expand_targets(
                        provider, cfg, account_ids=account_ids, emit=emit
                    )
                    pending_targets: list[_ExecutionTarget] = []
                    for target in exec_targets:
                        existing = self.storage.get_today_completed_record(
                            provider.id,
                            provider_biz_date,
                            account_id=target.account_id,
                        )
                        if existing and missed_only:
                            emit(
                                "info",
                                f"{target.display_name} 本业务日（{provider_biz_date}）已有完成记录，跳过执行。",
                                provider.id,
                                target.account_id,
                                target.account_name,
                            )
                            results.append(
                                CheckinResult(
                                    provider_id=provider.id,
                                    display_name=target.display_name,
                                    status=CheckinStatus.ALREADY_DONE,
                                    message="本业务日已完成签到（本地账本缓存命中）。",
                                    biz_date=provider_biz_date,
                                    account_id=target.account_id,
                                    account_name=target.account_name,
                                    dry_run=False,
                                )
                            )
                            continue
                        pending_targets.append(target)

                    if not pending_targets:
                        continue

                    jitter_minutes = self._effective_jitter_minutes(cfg, settings)
                    base_offset_sec = float(
                        random.randint(0, jitter_minutes * 60)
                        if jitter_minutes > 0
                        else 0
                    )
                    for acc_idx, target in enumerate(pending_targets):
                        gap_sec = (
                            self._resolve_account_interval_seconds(cfg)
                            if acc_idx > 0
                            else 0.0
                        )
                        scheduled_items.append(
                            (base_offset_sec, idx, acc_idx, target, gap_sec)
                        )

                scheduled_items.sort(key=lambda item: (item[0], item[1], item[2]))
                for offset_sec, _idx, acc_idx, target, _gap_sec in scheduled_items:
                    if offset_sec > 0 and acc_idx == 0:
                        emit(
                            "info",
                            f"{target.display_name} 计划错峰等待 {int(round(offset_sec))} 秒（等待期间不阻塞手动签到）...",
                            target.provider.id,
                            target.account_id,
                            target.account_name,
                        )

                schedule_origin = time.monotonic()
                lock_wait = self.provider_timeout_seconds + 5.0
                last_remote_finish: dict[str, float] = {}
                for offset_sec, _idx, _acc_idx, target, gap_sec in scheduled_items:
                    now_mono = time.monotonic()
                    remaining = offset_sec - (now_mono - schedule_origin)
                    gap_remaining = 0.0
                    if gap_sec > 0 and target.provider.id in last_remote_finish:
                        gap_remaining = (
                            last_remote_finish[target.provider.id] + gap_sec
                        ) - now_mono
                    wait_sec = max(remaining, gap_remaining)
                    if wait_sec > 0:
                        if gap_remaining > max(0.0, remaining):
                            emit(
                                "info",
                                f"等待 {wait_sec:.1f} 秒后继续执行下一个账号（等待期间不阻塞手动签到）...",
                                target.provider.id,
                                target.account_id,
                                target.account_name,
                            )
                        await asyncio.sleep(wait_sec)

                    provider = target.provider
                    try:
                        async with self._acquire_run_lock_async(
                            wait_timeout=lock_wait
                        ):
                            self._safe_mark_stale_runs(
                                settings, exclude_run_id=actual_run_id
                            )
                            cfg = self.storage.get_provider_config(provider.id)
                            if not cfg.enabled and not provider_ids and not account_ids:
                                emit(
                                    "info",
                                    f"等待期间插件 {target.display_name} 已被禁用，跳过执行。",
                                    provider.id,
                                    target.account_id,
                                    target.account_name,
                                )
                                continue
                            effective_target = _ExecutionTarget(
                                provider, cfg, target.account
                            )
                            if target.account is not None:
                                fresh_acc = self.storage.get_provider_account(
                                    provider.id, target.account.account_id
                                )
                                if fresh_acc is None or (
                                    not fresh_acc.enabled and not account_ids
                                ):
                                    emit(
                                        "info",
                                        f"等待期间账号 {target.display_name} 已停用或删除，跳过执行。",
                                        provider.id,
                                        target.account_id,
                                        target.account_name,
                                    )
                                    continue
                                effective_target = _ExecutionTarget(
                                    provider, cfg, fresh_acc
                                )

                            result, hit_remote = await self._execute_target(
                                effective_target,
                                settings,
                                actual_run_id=actual_run_id,
                                missed_only=missed_only,
                                dry_run=False,
                                emit=emit,
                            )
                            results.append(result)
                            if hit_remote:
                                last_remote_finish[provider.id] = time.monotonic()
                    except RunLockBusyError as exc:
                        fallback_date = today_biz_date(settings.timezone)
                        result = CheckinResult(
                            provider_id=provider.id,
                            display_name=target.display_name,
                            status=CheckinStatus.FAILED,
                            message=f"{target.display_name} 等待执行锁超时：{exc}",
                            biz_date=fallback_date,
                            account_id=target.account_id,
                            account_name=target.account_name,
                            dry_run=False,
                            raw_error_type="RunLockBusyError",
                        )
                        try:
                            self.storage.save_checkin_result(actual_run_id, result)
                        except Exception:  # noqa: BLE001
                            pass
                        results.append(result)
                        emit(
                            "warning",
                            result.message,
                            provider.id,
                            target.account_id,
                            target.account_name,
                        )

                notify_biz_date = today_biz_date(settings.timezone)
                self._notify_for_results(
                    results, notify_biz_date, notify=notify, dry_run=False
                )
                self.storage.record_run_finish(actual_run_id, "completed")
                try:
                    with acquire_run_lock(self.lock_path):
                        self._maybe_run_maintenance(settings, emit)
                except RunLockBusyError:
                    emit("info", "当前有其他签到任务正在执行，本次跳过自动维护。")
            except asyncio.CancelledError:
                self.storage.record_run_finish(actual_run_id, "interrupted")
                raise
            except Exception:
                self.storage.record_run_finish(actual_run_id, "error")
                raise

        return RunSummary(
            run_id=actual_run_id,
            trigger_type=trigger_type,
            started_at=started_at,
            finished_at=utc_now_iso(),
            results=results,
        )
