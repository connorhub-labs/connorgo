"""Run ConnorGo:  python -m connorgo   (or the `connorgo` command after pip install)."""
import os
import sys


def run():
    # the server modules import each other by plain name (server, kgs, igs, ...)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import server
    server.main()


if __name__ == "__main__":
    run()
