# Using CardScan

CardScan is installed from the browser: open the app on an iPad, then Share → **Add to Home Screen**. It works as a normal app after that.

## Scanning
1. **📷 Scan** takes or picks a photo of one binder page (or a single card). Several photos can be queued; each scan takes a while on a local model.
2. The app straightens the page, finds the cards (it detects a 3x3 grid and squares up a tilted page), crops each card and has the vision model read it.
3. Each card is matched against TCGdex / Pokémon TCG data using name, number, HP, artist, attacks and artwork.
4. The photo is fingerprinted, so scanning the same page twice is flagged.

## Reviewing (the deck)
- Swipe through each card: **add** it, **skip** it, or open the **version picker** to choose another printing.
- Cards the app is unsure about are marked for review with a reason.
- Skipped cards are not lost: **⏭ Skipped (n)** brings them back.
- Search by name if the match is wrong. Tap a card photo to zoom.
- **Rescan** re-reads a page from the Photos tab; it defaults to Auto layout.

## Tabs
- **Scan**: the current scan and the review deck.
- **Photos**: every uploaded page, with thumbnails, a full-size view and rescan.
- **Binder**: your collection with totals and prices (cards are assumed Near Mint).
- **⚙️ Admin**: vision-model settings (see [admin.md](admin.md)).

## Tips
- Even light, no glare, camera square to the page. Yellow-bordered cards help page detection.
- Blurry or glary cards are the most common misreads; use the version picker or search.
