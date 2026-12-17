# Pilot report (example)

> Made by `pnpm e2e:dollars` from the relay's activity record of that run: one test wallet on two devices, on the builder's own test stream, on a local devnet. It is not pilot data. Every target reads 0 because builder streams never count.

Made 2026-12-17 05:23 UTC from 11 events in the dollars end-to-end run on a local devnet, on 2026-12-17.
Only streamers outside the team count. Builder streams are listed, not counted. Under 20, a share is written as "x of y".

## Against the build plan's targets

| Measure | Target | Result | Met |
|---|---|---|---|
| Streamers who ran two sessions | ≥ 6 | 0 | no |
| Viewers who opened a pay page | ≥ 60 | 0 | no |
| Viewers who tapped | ≥ 40 | 0 | no |
| Viewers who funded a channel and made 3+ paid taps | ≥ 25 | 0 | no |
| Session-1 paying viewers who came back in a later session | ≥ 30% | no second sessions yet | not yet |
| Goals run (hit or missed) | ≥ 10 | 0 | no |
| Goals that hit | 30–70% | no goals yet | not yet |
| Stuck pledges | 0 | 0 | not yet |
| Letters of intent naming fee and currency | ≥ 5 | 0 | no |

## Streamers

| Streamer | Sessions | Opened | Tapped | Paid | Taps fired (free) | Not charged | Charged | Goals hit |
|---|---|---|---|---|---|---|---|---|
| demo (builder, not counted) | 1 | 1 | 1 | 1 | 5 (1) | 0 | $0.50 | – |

## Refundable or all-pay goals

| Mode | Goals | Hit | Missed | Hit rate | Pledgers | Pledges |
|---|---|---|---|---|---|---|
| Refundable | 0 | 0 | 0 | – | 0 | 0 |
| All-pay | 0 | 0 | 0 | – | 0 | 0 |

## Letters of intent

None entered yet.

## How it is counted

- **Session:** the stream taking taps. Windows less than 15 minutes apart are one session. A window shorter than 5 minutes with no taps isn't counted.
- **Opened:** distinct addresses that loaded the pay page, once a day. An address is a keyed hash, so people behind one address count once, and a phone that changes networks may count twice.
- **Tapped:** distinct viewers with a tap that fired or was released, free or paid. A viewer is a keyed hash of their wallet's lock args. Before they sign in, it is their node's key, so the same person on two devices may count twice until they sign in.
- **Funded:** a viewer with three or more paid taps that fired. A paid tap needs a channel with money in it, so this also counts channels opened before the record began. Free taps never count here.
- **Came back:** of the viewers who made a paid tap in a streamer's first session, those who made one in a later session of the same streamer. Only streamers with a second session count. Free taps don't count. The record can't tell whether a viewer was prompted to come back.
- **Goals:** goal and vote results from the streamer's signed record. Cancelled goals aren't in the hit rate.
- **Stuck pledges:** pledges the hub saw paid that the record leaves without an end, plus any difference between the hub's count and the record.
- **Left out:** the builder's streams (demo), and no viewers marked as the team's.
