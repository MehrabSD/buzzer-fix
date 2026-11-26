# How Quiz Buzzer works

This is the technical side: how presses are timed and ranked fairly, how the answer queue runs,
and what the phones and the server say to each other. The [README](../README.md) covers using it.

## The problem

Every phone reaches the laptop over a different path. On good Wi-Fi a message takes a few
milliseconds; on mobile data it takes 30 to 300 ms, with random spikes. Wi-Fi power saving can also
hold a packet for 100 ms or more. Human reaction times differ by a few tens of milliseconds, so a
buzzer that ranks presses by **when they arrive** mostly measures network quality.

Quiz Buzzer ranks presses by **when they happened**. Everything below serves that.

## 1. Timing the press on the phone

`public/js/player.js` listens for `pointerdown` (with `touchstart` and `mousedown` fallbacks on
old browsers), not `click`. A click fires only when the finger lifts, and older mobile browsers
delay it further. The press time is the event's own `timeStamp`, which the browser sets when the
touch is registered. It isn't the time this code got to run, so a busy page can't add delay. The
timestamp uses the same high-resolution, monotonic clock as `performance.now()`. If a browser
reports something implausible, the page falls back to `performance.now()`.

The press is sent before anything on the page is redrawn. The page sets `touch-action: none`
on the buzzer and disables text selection and long-press menus, so no gesture handling gets in
the way.

## 2. Keeping each phone's clock in sync with the laptop

The phone's `performance.now()` has nothing to do with the laptop's clock, so each phone
continuously works out the offset between them (`public/js/clocksync.js`, the same file the tests
and the simulation run).

The phone sends `{t:'p', c: c0}` stamped with its own time `c0`. The server answers immediately with
`{t:'P', c: c0, s}`, where `s` is the server's time when the ping arrived. The phone notes the
arrival time `c1`. If the network were symmetric:

```
offset = s - (c0 + c1) / 2          (server time = phone time + offset)
```

Neither direction can take negative time, so each sample also proves the true offset lies within
`offset ± rtt/2`, where `rtt = c1 - c0`. The estimator:

- keeps the last 60 seconds of samples (40 at most), each range widened by 100 ppm of its age to
  allow for clock drift;
- **intersects** all the ranges and takes the middle. Random queueing delays in either direction
  only make a range wider on one side, so they cancel out even if no single ping was fast both
  ways. What is left is half the difference between the network's fastest uplink and fastest
  downlink, which no two-party clock sync can observe;
- reports half the width of the intersection as a hard bound on its error (shown on the phone as
  "Clock synced to ±N ms");
- falls back to the median offset of the fastest round trips if the ranges ever contradict each
  other (a clock jump).

Pings go out as a burst of 8 when the phone connects or comes back to the page, then every
2 seconds; the regular traffic also keeps phone Wi-Fi from dozing. After the page has been hidden
for more than 3 seconds, the sync starts over, because some phones pause the clock while asleep.
It also starts over when the server restarts: the server's `boot` id changes.

## 3. Sending the press

```
{ t: 'buzz', at: <press time in server ms, or null if not synced yet>,
  ago: <ms between the press and this message being sent>, unc: <sync error bound> }
```

If the connection is down, the press waits in a queue and goes out on reconnect. The message is
built at sending time, so `ago` says how long it waited, and `at` is dropped if the sync started
over in between.

## 4. Ranking on the server (`src/game.js`)

When a press arrives at server time `recv`:

1. **Press time.** It is `at` if present. Otherwise the server estimates `recv - ago - (half the
   phone's median round trip)`.
2. **Safety limits.** A press can't be later than its arrival (`at <= recv`). It also can't claim
   more network delay than that phone has shown: the server measures each phone's round trip with
   WebSocket ping frames, which the phone's browser answers by itself, every 2 seconds. The
   credit is capped at the phone's worst recent round trip plus 60 ms, kept between 120 ms and
   1 s. This stops forged timestamps and stops a press that sat in a queue for 10 seconds from
   jumping the line.
3. **Which question.** A press made before the current question started belongs to an earlier
   question and is ignored.
4. **Locked buzzers.** A press made while the buzzers were locked counts as early. It locks that
   team out for the early-press penalty (0.25 s by default), measured from that press. Repeated
   tapping before the buzzers open only keeps the team locked. A press made *before* the host
   locked the buzzers still counts even if it arrives after, because what matters is when it was
   made.
5. **The queue.** A team's first valid press puts it in the queue. If a teammate's phone pressed
   even earlier and that press arrives later, the team moves up. Teams that have had a turn stay
   in turn order at the top; teams still waiting are ordered by press time.

## 5. Waiting for presses that are still on their way

The first team to *arrive* isn't necessarily the first to *press*. Before giving the leading team
its turn, the server waits until:

```
now >= leader.at + max(credit of every connected phone that hasn't pressed yet)
```

Any earlier press would have arrived by then, so the leader is final. If every phone has pressed,
or the others have disconnected or gone silent for 7 seconds, there is nothing to wait for and the
turn starts at once. On Wi-Fi the wait is typically 100 to 250 ms; it never exceeds 1 second.

## 6. The answer queue

- Opening a question opens all buzzers and clears the queue. The next waiting team in the queue
  gets the **turn** once it is final (section 5).
- A turn has a countdown (`answerSeconds`, 10 by default, 0 for none). The server runs the timer;
  the screens only display it, converting the deadline with their synced clocks. If the host's tab
  is in the background behind slides, the game is unaffected.
- **Correct**: the team scores `pointsCorrect`, or `pointsSteal` if it wasn't the first turn of the
  question. The question ends and the buzzers lock.
- **Wrong** or **time up** (when `autoPass` is on): the team scores `pointsWrong` and is out for the
  question; the next waiting team gets the turn with a fresh countdown. With `autoPass` off, time
  up only marks the turn as expired and the host decides.
- Teams can keep buzzing while another team answers; they join the queue in press order.
- When every team has had a turn and failed, the question ends by itself. **End question** ends
  it at any time.
- **Undo** reverses the last mark (correct, wrong, time up, end question). It restores the turn
  as **paused**, with the time it had left, puts the scores back, reopens the buzzers if that mark
  closed them, and keeps any presses that arrived since.

## 7. What the phones and the host say to the server

All messages are small JSON objects over one WebSocket (`/ws`). Compression is off, and Nagle's
algorithm is off (`TCP_NODELAY`), so small messages go out at once.

| From | Message | Meaning |
|---|---|---|
| server | `hi {boot, teams}` | sent on connect: server instance id, team names for the join screen |
| phone | `hello {role:'team', team, device}` | join a team, or rejoin with the saved `device {id, secret}` |
| host | `hello {role:'host', key}` | the host password; a browser on the laptop itself is trusted without one |
| server | `welcome` | joined; phones get their `device` credentials |
| phone/host | `p {i, c}` / server `P {i, c, s}` | clock-sync ping and answer |
| phone | `buzz {at, ago, unc}` | a press; answered with `ack {s, pos, lockMs}` (`ok`, `dup`, `early`, `lockout`, `locked`, `closed`, `stale`, `out`) |
| server | `team {v}` | everything one team's phones need: question, turn, their place, score |
| server | `host {v}` | everything the host screen needs |
| host | `cmd {cmd: next, correct, wrong, pause, resume, lock, unlock, end, undo, score, removeTeam, resetScores, newGame, settings}` | host controls |
| server | `info {lan, publicUrl, hostKey}` | the join addresses, for the host screen |
| server | `bye {reason}` | the team was removed, a new game started, or the phone was opened somewhere else |

Teams, scores, phones, settings and the host password are saved to `data/game-state.json` within a
second of any change. If the server restarts within 6 hours they come back, and the phones rejoin
by themselves.

## 8. Accuracy and limits

`npm run simulate` runs the real server and real WebSockets with five simulated phones. Their
clocks are up to ±10 s wrong and they drift. Their networks range from strong Wi-Fi to weak 4G,
with jitter, power-save spikes and lopsided up/down delays. Typical results:

| Phone's network | Timing error |
|---|---|
| Wi-Fi (strong, busy or power-saving) | under 5 ms |
| 4G, 45 ms up / 35 ms down | about 3 ms |
| weak 4G, 150 ms up / 130 ms down, jittery | about 9 ms |

With presses 30–70 ms apart, every round came out in the true order; ranking by arrival got none
right. With presses 5–20 ms apart, 94% of pairs were right, against 59% by arrival.

The remaining error is half the difference between a network's fastest uplink and fastest
downlink. Without an outside time reference such as GPS, no clock sync can see it. In practice,
presses within about 10 ms of each other on different mobile networks are a genuine tie.
