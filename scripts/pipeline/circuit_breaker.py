"""소스별 Circuit Breaker (v3.1 하드닝 ⑦).

* 소스별 8s 타임아웃은 main.py 의 asyncio.wait_for 가 강제한다.
* 연속 실패가 3회에 도달하면 circuit_state = 'OPEN' 으로 격리(Skip)하고
  텔레그램 경보 이벤트를 반환한다.
* OPEN 상태에서도 cooldown(기본 180분)이 지나면 1회 HALF_OPEN 프로브를 허용한다.
* 성공하면 연속 실패 카운터를 0으로 리셋하고 CLOSED 로 복귀한다.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


@dataclass
class SourceHealth:
    source_id: str
    source_name: str = ""
    last_success_at: str | None = None
    last_attempt_at: str | None = None
    last_http_status: int | None = None
    consecutive_failures: int = 0
    circuit_state: str = "CLOSED"
    opened_at: str | None = None
    last_error: str | None = None
    total_success: int = 0
    total_failure: int = 0
    updated_at: str | None = None

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> "SourceHealth":
        return cls(
            source_id=str(row.get("source_id")),
            source_name=str(row.get("source_name") or ""),
            last_success_at=row.get("last_success_at"),
            last_attempt_at=row.get("last_attempt_at"),
            last_http_status=row.get("last_http_status"),
            consecutive_failures=int(row.get("consecutive_failures") or 0),
            circuit_state=str(row.get("circuit_state") or "CLOSED"),
            opened_at=row.get("opened_at"),
            last_error=row.get("last_error"),
            total_success=int(row.get("total_success") or 0),
            total_failure=int(row.get("total_failure") or 0),
            updated_at=row.get("updated_at"),
        )

    def to_row(self) -> dict[str, Any]:
        return self.__dict__.copy()


@dataclass
class CircuitBreaker:
    states: dict[str, SourceHealth] = field(default_factory=dict)
    failure_threshold: int = 3
    cooldown_minutes: int = 180

    def register(self, source: dict[str, Any]) -> SourceHealth:
        sid = source["id"]
        if sid not in self.states:
            self.states[sid] = SourceHealth(source_id=sid, source_name=source.get("name", sid))
        else:
            self.states[sid].source_name = source.get("name", self.states[sid].source_name)
        return self.states[sid]

    def should_skip(self, source_id: str, now: datetime | None = None) -> tuple[bool, str]:
        """OPEN 이면서 cooldown 이 끝나지 않았으면 True."""
        state = self.states.get(source_id)
        if state is None or state.circuit_state != "OPEN":
            return False, ""
        now = now or _utcnow()
        opened = _parse_iso(state.opened_at) or now
        if now - opened < timedelta(minutes=self.cooldown_minutes):
            remaining = int((timedelta(minutes=self.cooldown_minutes) - (now - opened)).total_seconds() // 60) + 1
            return True, f"circuit OPEN (약 {remaining}분 후 재시도)"
        # cooldown 경과 → HALF_OPEN 프로브 허용
        state.circuit_state = "HALF_OPEN"
        return False, "circuit HALF_OPEN probe"

    def record_success(self, source_id: str, http_status: int | None = None,
                       now: datetime | None = None) -> dict[str, Any] | None:
        now = now or _utcnow()
        iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        state = self.states.setdefault(source_id, SourceHealth(source_id=source_id))
        was_open = state.circuit_state in ("OPEN", "HALF_OPEN")
        state.consecutive_failures = 0
        state.circuit_state = "CLOSED"
        state.opened_at = None
        state.last_error = None
        state.last_http_status = http_status
        state.last_success_at = iso
        state.last_attempt_at = iso
        state.total_success += 1
        state.updated_at = iso
        if was_open:
            return {"type": "circuit_closed", "source_id": source_id, "message": f"소스 복구됨: {state.source_name or source_id}"}
        return None

    def record_failure(self, source_id: str, error: str, http_status: int | None = None,
                       now: datetime | None = None) -> dict[str, Any] | None:
        now = now or _utcnow()
        iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        state = self.states.setdefault(source_id, SourceHealth(source_id=source_id))
        was_open = state.circuit_state == "OPEN"
        state.consecutive_failures += 1
        state.last_http_status = http_status
        state.last_error = (error or "")[:500]
        state.last_attempt_at = iso
        state.total_failure += 1
        state.updated_at = iso
        alert: dict[str, Any] | None = None
        if state.consecutive_failures >= self.failure_threshold:
            state.circuit_state = "OPEN"
            state.opened_at = iso
            if not was_open:
                alert = {
                    "type": "circuit_opened",
                    "source_id": source_id,
                    "message": (
                        f"🚨 수집 소스 격리(OPEN): {state.source_name or source_id} — "
                        f"{state.consecutive_failures}회 연속 실패, 마지막 오류: {state.last_error[:160]}"
                    ),
                }
        return alert

    def open_sources(self) -> list[SourceHealth]:
        return [s for s in self.states.values() if s.circuit_state == "OPEN"]
