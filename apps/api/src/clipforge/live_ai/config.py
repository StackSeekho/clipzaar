"""User-configurable live AI options (per recording), validated against safe bounds."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, ClassVar

from clipforge.core.errors import InvalidInput


@dataclass
class LiveAIConfig:
    minClipS: int = 15  # noqa: N815 - camelCase is the API/JSON contract
    maxClipS: int = 60  # noqa: N815
    detectionIntervalS: int = 60  # noqa: N815 - how often the transcript window is scored
    maxCandidates: int = 10  # noqa: N815 - live candidates kept per recording
    autoRender: bool = False  # noqa: N815
    bufferS: int = 1800  # noqa: N815 - rolling buffer kept on disk (retain_mode=buffer) / analysed history
    aspect: str = "9:16"

    MIN_BUFFER_S: ClassVar[int] = 300  # lowered in tests only

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def build(cls, defaults: dict[str, Any], overrides: dict[str, Any] | None) -> LiveAIConfig:
        known = set(cls.__dataclass_fields__)
        merged = {k: v for k, v in {**defaults, **(overrides or {})}.items() if k in known and v is not None}
        cfg = cls(**merged)
        cfg.validate()
        return cfg

    def validate(self) -> None:
        def bad(msg: str) -> None:
            raise InvalidInput(msg, code="INVALID_AI_CONFIG")

        if not 5 <= self.minClipS <= 120:
            bad("Minimum clip duration must be between 5 and 120 seconds.")
        if not 10 <= self.maxClipS <= 180:
            bad("Maximum clip duration must be between 10 and 180 seconds.")
        if self.minClipS >= self.maxClipS:
            bad("Minimum clip duration must be shorter than the maximum.")
        if not 15 <= self.detectionIntervalS <= 900:
            bad("Detection frequency must be between 15 seconds and 15 minutes.")
        if not 1 <= self.maxCandidates <= 50:
            bad("Maximum candidate clips must be between 1 and 50.")
        if not self.MIN_BUFFER_S <= self.bufferS <= 6 * 3600:
            bad("Buffer duration must be between 5 minutes and 6 hours.")
        if self.bufferS < self.maxClipS * 4:
            bad("The buffer must hold at least four maximum-length clips.")
        if self.aspect not in ("9:16", "1:1", "16:9"):
            bad("Aspect must be 9:16, 1:1 or 16:9.")
