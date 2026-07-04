# Algorithm Resetter

A single-page web tool that seeds your YouTube watch history with a curated-but-random set of videos, so your recommendation algorithm drifts toward fresh territory instead of staying in its bubble. Pick topic lanes; it picks surprising specifics; a muted mini-player watches them for you.

**Live site:** https://magitekzed.github.io/algorithm-resetter/

## How it works

1. Pick up to 5 topic chips (or type your own) and tune the knobs — videos per topic, length range, popularity (deep-cut ↔ viral), recency, watch percentage.
2. Hit **Shake It Up** to build a queue, veto anything you don't like.
3. **Start Session**: a muted embedded player auto-plays each video to ~half its length, then advances. Do something else while it runs — the watch time lands in your signed-in YouTube history and steers your recommendations.

For it to count you must be signed in to YouTube in this browser with watch history enabled. A first-run check verifies views are actually landing in your history; if your browser blocks third-party cookies, one click switches to popup mode (plays real youtube.com pages — always counts).

## API key setup (~2 minutes, free)

The tool uses the YouTube Data API with **your own free key**, stored only in your browser:

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a project (any name).
2. In **APIs & Services → Library**, enable **YouTube Data API v3**.
3. In **APIs & Services → Credentials**, create an **API key** and paste it into the tool's ⚙ settings.
4. Recommended: restrict the key to HTTP referrer `https://magitekzed.github.io/*` and to the YouTube Data API only.

A session uses ~500 of your 10,000 free daily quota units — 20+ sessions a day.

## Privacy & terms

Everything is stored locally in your browser (localStorage). The API key is sent only to Google's API. This tool automates *your own* viewing, in *your own* signed-in browser, through YouTube's official embed player or real watch pages. It performs no automated engagement — no likes, subscriptions, or comments — and is not a view-inflation tool.

## Development

No build step — plain HTML/CSS/JS ES modules, deployed via GitHub Pages. See [DESIGN.md](DESIGN.md) for the full design.
