# Multilingual card recognition: design

Status: design. The UI is already translatable (en, ja, fr, de). Card recognition is English-only today.

## What is English-only now
- Card lookup: `api.tcgdex.net/v2/en` and pokemontcg.io (English).
- Local index `dex_cards` (about 20k English cards) and artwork fingerprints `dex_fp`.
- Text ranking (name, attacks, artist) assumes English strings.

## Plan
1. **Card language per card.** Add `lang` to scan results and `collection` (default `en`). The vision read also returns the printed language (it is visible: script, set symbol area, the language of the rules text). A per-photo override in the UI fixes wrong guesses.
2. **Language-aware lookups.** Replace the hard-coded `DEX` base with `https://api.tcgdex.net/v2/${lang}`. Cache keys (`card_cache`, `ref_images`) include the language.
3. **Shared ids first (fr, de).** English, French and German cards share set/number ids, so identification can run language-neutral (artwork fingerprint + number + set total) and then fetch the localized card by id. Text ranking uses the localized names and attacks.
4. **Per-language indexes.** `dex_cards` and `dex_fp` get a `lang` column; the builder runs per language (fingerprints can be shared across languages that use the same artwork id, so French and German only need the text index).
5. **Japanese.** Japanese sets have their own ids and numbers; needs its own index and fingerprints, and a vision read of Japanese text. Evaluate qwen3-vl on real Japanese cards before committing to it; artwork plus number is the fallback.
6. **Data pack.** Packs are published per language.

## Order
1. `lang` in the schema, results and collection; per-photo override.
2. Language-aware lookups and caches (en, fr, de).
3. Per-language text index; artwork index reuse.
4. Japanese index and read.

## Needs test photos
A French, German and Japanese binder page each, to measure real accuracy.
