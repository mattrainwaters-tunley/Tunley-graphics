# Tunley-graphics

Tunley Athletic FC graphic maker: https://mattrainwaters-tunley.github.io/Tunley-graphics/

## Blurb writer

The "Write a blurb" box at the bottom of `index.html` writes the upcoming-matches
post text. It calls the `write-blurb` Supabase edge function
(`supabase/functions/write-blurb/index.ts`), which reads fixtures, results,
scorers and the league table from the database, gets the kick-off weather from
Open-Meteo, and asks Claude to write it in the club's style.

Setup (once):
1. Run `supabase/migrations/20261208_blurb_log.sql` (daily limit log).
2. Deploy the function with JWT verification off.
3. Add the secret `ANTHROPIC_API_KEY` in Supabase (Edge Functions > Secrets).
   Optional: `BLURB_DAILY_LIMIT` (default 40 a day).

Free mode: with no key, no credit left, an API error, or the daily limit used up,
the box shows the facts and a prompt anyone can paste into their own Claude.
Removing the key later costs the club nothing and nothing breaks.
