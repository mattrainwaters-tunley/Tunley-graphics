/* write-blurb

   Writes the "upcoming matches" social blurb for Tunley Athletic FC, for the
   blurb box at the bottom of the graphic maker.

   It gathers the facts itself, so the page only has to say which days:
   - fixtures, recent results, scorers, past meetings: the `matches`, `goals`
     and `players` tables
   - league position for Tunley and the opponent: the `standings` table
   - kick-off weather: Open-Meteo, at the venue (venues lat/long, or the
     postcode via postcodes.io)

   Then it asks Claude to write the blurb in the club's style.

   POST body (all optional):
     { from: "YYYY-MM-DD", to: "YYYY-MM-DD",   // London dates, default today .. +7 days
       teams: ["Firsts","Reserves","U18s"],
       note: "free text, e.g. 'mention the Christmas raffle'",
       factsOnly: true }                        // skip Claude, just return the facts + prompt

   Returns { blurb, facts, prompt, matches, model } or { error }.

   Secrets: ANTHROPIC_API_KEY. Free mode: with no key, out of credit, any API
   error, or the daily limit hit, it still returns the facts and a ready-made
   prompt anyone can paste into their own Claude (blurb: null, reason says why).
   So removing the key later costs nothing and nothing breaks.
   Optional: BLURB_DAILY_LIMIT (default 40 Claude calls per 24 hours, counted
   in the blurb_log table) so an open link can't run up a bill.

   Anyone with the link can call this, so verify_jwt is off and the page sends
   the public (publishable) key like its other requests. */

import { createClient } from 'npm:@supabase/supabase-js@2';
import Anthropic from 'npm:@anthropic-ai/sdk';

const MODEL = 'claude-opus-5-5';
const TEAMS = ['Firsts', 'Reserves', 'U18s'];
const HOME_POSTCODE = 'BA2 0DZ'; // Tunley Recreation Centre
const LEAGUES: Record<string, string> = {
  Firsts: 'Somerset County League Division 3',
  Reserves: 'Mid Somerset League',
  U18s: 'Mid Wilts Youth League (U17/18 Yellow)',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

/* ---------- dates, all in UK time ---------- */
const ukDay = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const ukTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
const ukNice = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
const addDays = (day: string, n: number) => {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

type Match = {
  id: number; team: string; opponent: string; match_date: string; home_away: string | null;
  competition: string | null; venue: string | null; status: string | null;
  tunley_score: number | null; opponent_score: number | null;
  tunley_pens: number | null; opponent_pens: number | null;
  venues: { venue_name: string; postcode: string | null; latitude: number | null; longitude: number | null } | null;
};

const isAway = (m: Match) => (m.home_away || '').toLowerCase().startsWith('a');
const isCup = (m: Match) => !!m.competition && !/^league$/i.test(m.competition.trim());
const played = (m: Match) => m.tunley_score !== null && m.opponent_score !== null;

function resultLine(m: Match, scorers: string[]) {
  const us = m.tunley_score!, them = m.opponent_score!;
  let r = us > them ? 'W' : us < them ? 'L' : 'D';
  let score = `${us}-${them}`;
  if (m.tunley_pens !== null && m.opponent_pens !== null) {
    score += ` (pens ${m.tunley_pens}-${m.opponent_pens})`;
    r = m.tunley_pens > m.opponent_pens ? 'W on pens' : 'L on pens';
  }
  const where = isAway(m) ? 'A' : 'H';
  const comp = isCup(m) ? `, ${m.competition}` : '';
  const sc = scorers.length ? `; scorers: ${scorers.join(', ')}` : '';
  return `${ukNice(m.match_date)} v ${m.opponent} (${where}${comp}): ${r} ${score}${sc}`;
}

/* Standings names don't always match fixture names exactly ("Tunley Athletic First"). */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(fc|afc|first|1st)\b/g, '').trim();
function findRow<T extends { team_name: string | null }>(rows: T[], name: string) {
  const n = norm(name);
  return rows.find((r) => r.team_name && norm(r.team_name) === n)
    ?? rows.find((r) => r.team_name && (norm(r.team_name).startsWith(n) || n.startsWith(norm(r.team_name))));
}

/* ---------- weather ---------- */
const WMO: Record<number, string> = {
  0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorms', 96: 'thunderstorms with hail', 99: 'thunderstorms with hail',
};

async function postcodeLatLon(pc: string): Promise<[number, number] | null> {
  try {
    const r = await fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(pc.replace(/\s+/g, '')));
    if (!r.ok) return null;
    const j = await r.json();
    return j?.result ? [j.result.latitude, j.result.longitude] : null;
  } catch {
    return null;
  }
}

async function weatherAt(m: Match): Promise<string | null> {
  const days = (new Date(m.match_date).getTime() - Date.now()) / 86400000;
  if (days > 15 || days < -1) return null; // outside the forecast window
  let ll: [number, number] | null = null;
  if (m.venues?.latitude != null && m.venues?.longitude != null) ll = [m.venues.latitude, m.venues.longitude];
  else if (m.venues?.postcode) ll = await postcodeLatLon(m.venues.postcode);
  if (!ll && !isAway(m)) ll = await postcodeLatLon(HOME_POSTCODE);
  if (!ll) return null;
  try {
    const day = ukDay(m.match_date);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${ll[0]}&longitude=${ll[1]}` +
      `&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m` +
      `&wind_speed_unit=mph&timezone=Europe%2FLondon&start_date=${day}&end_date=${day}`;
    const r = await fetch(url);
    if (!r.ok) return null;
    const h = (await r.json()).hourly;
    const want = `${day}T${ukTime(m.match_date).slice(0, 2)}:00`;
    const i = h.time.indexOf(want);
    if (i < 0) return null;
    const desc = WMO[h.weather_code[i]] ?? 'mixed';
    return `${Math.round(h.temperature_2m[i])}°C, ${desc}, ${h.precipitation_probability[i] ?? '?'}% chance of rain, wind ${Math.round(h.wind_speed_10m[i])} mph (forecast at kick-off)`;
  } catch {
    return null;
  }
}

/* ---------- the prompt ---------- */
const STYLE = `You write the short "upcoming matches" social media blurb for Tunley Athletic FC, a grassroots club near Bath, Somerset. Home ground: Tunley Recreation Centre, known as "the Rec". Fans call the club "the Tun".

Format:
- Open with the line: 🟢⚪ WEEKEND PREVIEW ⚪🟢  (or 🟢⚪ MATCHDAY ⚪🟢 if every game is on the same day)
- One block per match. First line of each block is the fixture line, exactly like:
  TEAM | Sat 12 Dec, 14:00 | v Opponent (H or A) | Venue
  using FIRSTS, RESERVES or U18s for TEAM.
- Under it, one or two short sentences. That is all.
- End with a blank line, then exactly: Up the Tun! 💚
  Never write "Up the Tunley".

Style rules:
- Do NOT cover every angle (form, past meetings, league position, scorers, weather) for every team. Pick one or two angles per team and vary them across the teams so it reads naturally, not like a template.
- Always flag a cup match clearly (e.g. start the sentence with 🏆 and name the cup).
- Warm, upbeat, local. Light banter is fine, never disrespectful to the opponent.
- British English. No hashtags. Emojis sparingly. No em dashes.
- Use only the facts given. Do not invent results, scorers, injuries or quotes. If a fact isn't there, don't use that angle.
- Output only the blurb text, nothing else.

Example of the tone (the facts in it are old, don't reuse them):
🟢⚪ WEEKEND PREVIEW ⚪🟢

FIRSTS | Sat 12 Dec, 14:00 | v Yatton & Cleeve United Reserves (A) | Hangstones Sports Ground
Yatton came to the Rec in October and left with a 1-0 win. Saturday's the chance to return the favour.

RESERVES | Sat 12 Dec, 14:00 | v Farrington Gurney (H) | The Rec
Back after a three-week break, against a Farrington side who've lost just once in the league all season. Expect around 10°C and drizzle, so proper Rec conditions.

U18s | Sun 13 Dec, 14:00 | v Trowbridge Wanderers Youth U17 Pumas (A) | Studley Green Community Centre
🏆 Cup day! The unbeaten-in-the-league U18s head to Trowbridge in the League Cup. Something's got to give.

Up the Tun! 💚`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }

  const today = ukDay(new Date().toISOString());
  const from = isDay(body.from) ? body.from : today;
  const to = isDay(body.to) ? body.to : addDays(from, 7);
  if (to < from || addDays(from, 31) < to) return json({ error: 'Pick a range of up to a month.' }, 400);
  const teams = Array.isArray(body.teams) ? TEAMS.filter((t) => (body.teams as unknown[]).includes(t)) : TEAMS;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
  const factsOnly = body.factsOnly === true;

  // Reads use the public key: everything read here is already public on the
  // club's pages (and the service role has no read grant on venues).
  // The service role is only for the private blurb_log table.
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!);
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  const [mq, sq] = await Promise.all([
    db.from('matches')
      .select('id, team, opponent, match_date, home_away, competition, venue, status, tunley_score, opponent_score, tunley_pens, opponent_pens, venues(venue_name, postcode, latitude, longitude)')
      .in('team', teams)
      .not('match_date', 'is', null)
      .order('match_date', { ascending: true }),
    db.from('standings').select('team_group, team_name, position, played, won, draw, lost, goal_difference, points, updated_at'),
  ]);
  if (mq.error) return json({ error: mq.error.message }, 500);
  const all = (mq.data ?? []) as unknown as Match[];
  const standings = sq.data ?? [];

  const upcoming = all.filter((m) => {
    const d = ukDay(m.match_date);
    return d >= from && d <= to && !played(m) && !/postponed|cancel/i.test(m.status || '');
  });
  if (!upcoming.length) {
    return json({ blurb: null, facts: '', prompt: '', matches: [], reason: 'no_matches',
      message: `No Tunley matches between ${from} and ${to}.` });
  }

  // scorers for every played match, in one query
  const playedIds = all.filter(played).map((m) => m.id);
  const scorers: Record<number, string[]> = {};
  if (playedIds.length) {
    const { data: goals } = await db.from('goals').select('match_id, minute, players(name)').in('match_id', playedIds);
    for (const g of (goals ?? []) as unknown as { match_id: number; players: { name: string } | null }[]) {
      if (!g.players?.name) continue;
      (scorers[g.match_id] ??= []).push(g.players.name);
    }
  }
  const scorerText = (id: number) => {
    const c: Record<string, number> = {};
    for (const n of scorers[id] ?? []) c[n] = (c[n] ?? 0) + 1;
    return Object.entries(c).map(([n, k]) => (k > 1 ? `${n} ${k}` : n));
  };

  const weather = await Promise.all(upcoming.map(weatherAt));

  const blocks = upcoming.map((m, i) => {
    const before = all.filter((x) => x.team === m.team && played(x) && x.match_date < m.match_date);
    const last5 = before.slice(-5);
    const meetings = before.filter((x) => norm(x.opponent) === norm(m.opponent));
    const prevGame = before.at(-1);
    const gap = prevGame ? Math.round((new Date(m.match_date).getTime() - new Date(prevGame.match_date).getTime()) / 86400000) : null;
    const group = standings.filter((s) => s.team_group === m.team);
    const us = group.find((s) => /tunley/i.test(s.team_name ?? ''));
    const them = findRow(group, m.opponent);
    const tbl = (s: typeof us) =>
      s ? `${s.position}${['th', 'st', 'nd', 'rd'][s.position % 10 > 3 || [11, 12, 13].includes(s.position % 100) ? 0 : s.position % 10]} of ${group.length}, P${s.played} W${s.won} D${s.draw} L${s.lost}, GD ${s.goal_difference > 0 ? '+' : ''}${s.goal_difference}, ${s.points} pts` : null;

    const lines = [
      `${m.team.toUpperCase()} | ${ukNice(m.match_date)}, ${ukTime(m.match_date)} | v ${m.opponent} (${isAway(m) ? 'A' : 'H'}) | ${m.venue || m.venues?.venue_name || (isAway(m) ? 'away' : 'The Rec')}`,
      `- Competition: ${isCup(m) ? `CUP MATCH (${m.competition})` : `league, ${LEAGUES[m.team]}`}`,
    ];
    if (last5.length) lines.push(`- Last ${last5.length} results, oldest first:\n` + last5.map((x) => '  ' + resultLine(x, scorerText(x.id))).join('\n'));
    if (gap !== null && gap >= 14) lines.push(`- First game for ${gap} days`);
    lines.push(meetings.length
      ? `- Earlier meetings this season:\n` + meetings.map((x) => '  ' + resultLine(x, scorerText(x.id))).join('\n')
      : `- No earlier meeting with them this season`);
    if (us) lines.push(`- Tunley in the league: ${tbl(us)}`);
    if (them) lines.push(`- ${m.opponent} in the league: ${tbl(them)}`);
    if (weather[i]) lines.push(`- Weather: ${weather[i]}`);
    return lines.join('\n');
  });

  const updated = standings.map((s) => s.updated_at).sort().at(-1);
  const facts = `Today is ${ukNice(new Date().toISOString())}.` +
    (updated ? ` League tables last updated ${ukNice(updated)}.` : '') +
    '\n\n' + blocks.join('\n\n');
  const prompt = `${STYLE}\n\nEverything you need is below, so there's no need to search or look anything up.\nWrite the blurb for these matches.${note ? `\nExtra request from the person asking: ${note}` : ''}\n\n${facts}`;
  const matches = upcoming.map((m) => ({ team: m.team, opponent: m.opponent, date: ukDay(m.match_date), time: ukTime(m.match_date), cup: isCup(m) }));

  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (factsOnly || !key) {
    return json({ blurb: null, facts, prompt, matches, reason: factsOnly ? 'facts_only' : 'no_key' });
  }

  // daily cap, so an open link can't run up a bill
  const limit = Number(Deno.env.get('BLURB_DAILY_LIMIT') ?? 40);
  const since = new Date(Date.now() - 86400000).toISOString();
  const { count } = await admin.from('blurb_log').select('id', { count: 'exact', head: true }).gte('created_at', since);
  if ((count ?? 0) >= limit) {
    return json({ blurb: null, facts, prompt, matches, reason: 'daily_limit',
      message: `The blurb writer has hit its limit of ${limit} for today. Copy the prompt into Claude instead.` });
  }

  try {
    const client = new Anthropic({ apiKey: key });
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: STYLE,
      messages: [{ role: 'user', content: `Write the blurb for these matches.${note ? `\nExtra request from the person asking: ${note}` : ''}\n\n${facts}` }],
    } as never);
    const text = (res.content as { type: string; text?: string }[])
      .filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    await admin.from('blurb_log').insert({
      date_from: from, date_to: to, model: res.model,
      input_tokens: res.usage?.input_tokens ?? null, output_tokens: res.usage?.output_tokens ?? null,
    });
    if (res.stop_reason === 'refusal' || !text) {
      return json({ blurb: null, facts, prompt, matches, reason: 'no_text', message: 'Claude did not write a blurb this time. Try again.' });
    }
    // belt and braces on the sign-off
    const blurb = text.replace(/Up the Tunley!?/gi, 'Up the Tun!');
    return json({ blurb, facts, prompt, matches, model: res.model });
  } catch (e) {
    // No credit, bad key, Anthropic down: fall back to free mode rather than break.
    console.log('claude call failed:', String((e as Error).message ?? e));
    return json({ blurb: null, facts, prompt, matches, reason: 'api_error' });
  }
});
