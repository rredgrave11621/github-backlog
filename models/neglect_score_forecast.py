"""Compatibility entry point for the neglect-score model.

New development belongs in the ``models.neglect_score`` package. This wrapper
keeps the original import and executable path working for existing tooling.
"""

from __future__ import annotations

import sys
from pathlib import Path

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from models.neglect_score import forecast_daily_scores  # noqa: E402
from models.neglect_score.cli import main  # noqa: E402

__all__ = ["forecast_daily_scores", "main"]


if __name__ == "__main__":
    raise SystemExit(main())
