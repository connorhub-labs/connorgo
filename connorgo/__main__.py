"""`python -m connorgo` / `connorgo`: ConnorGo is now Gobana; this runs `gobana` with the same arguments."""
import sys


def main():
    print("ConnorGo is now Gobana: running `gobana` (use `python -m gobana` from now on)", file=sys.stderr)
    from gobana.__main__ import main as gobana_main
    return gobana_main()


if __name__ == "__main__":
    sys.exit(main())
