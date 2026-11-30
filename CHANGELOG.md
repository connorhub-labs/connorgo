# Changelog

ConnorGo checks this file and the version in `pyproject.toml` to tell you about updates (Me → Updates).
To release: add a `## x.y.z` section at the top with short bullet points people will read, then bump `version` in
`pyproject.toml` to match. Every install sees it within a day.

## 0.9.1

- Phone or tablet: when you already open ConnorGo from another address (like your own domain), it says phone access
  already works and gives you the link, instead of offering a Tailscale setup that can't work there.

## 0.9.0

- Updates: ConnorGo now tells you when a new version is out (Me → Updates) and updates itself with one tap.
- Report a problem (Me → Help) sends a report to the developers without a GitHub account. You see it before it's sent.
- Installs from a zip, so Git isn't needed, and works with any AI assistant (INSTALL_WITH_AI.md).
- Windows fixes: the log file works when ConnorGo starts at login, and diagnostics find uv and Tailscale.

## 0.8.0

- First public version.
