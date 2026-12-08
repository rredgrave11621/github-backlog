"""Private JSON-over-stdin entry point for the dashboard server."""

import json
import sys

from . import build_history, build_team_forecasts


def dispatch(payload):
    operation = payload["operation"]
    if operation == "history":
        return build_history(payload["observations"], **payload["options"])
    if operation == "team-forecasts":
        return build_team_forecasts(payload["observations"], payload["roster"], payload["timeZone"])
    raise ValueError("Unknown analytics operation.")


def main():
    try:
        payload = json.load(sys.stdin)
        result = dispatch(payload)
        output = json.dumps(result, separators=(",", ":"), allow_nan=False)
    except (KeyError, TypeError, ValueError) as error:
        print(f"Analytics input error: {error}", file=sys.stderr)
        return 2
    print(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
