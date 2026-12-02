"""Allow the model to run as ``python3 -m models.neglect_score``."""

from .cli import main


if __name__ == "__main__":
    raise SystemExit(main())
