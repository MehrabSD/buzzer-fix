# Quiz Buzzer

Teams buzz on their phones; the host's laptop shows who pressed first, runs a timed answer
queue with steals, and keeps the score.

What makes it fair: presses are ranked by **the moment each screen was touched**, measured on
the phone and corrected for network delay. They are not ranked by when the press happened to
reach the laptop. A team on slow mobile data doesn't lose to a team that pressed later on fast
Wi-Fi.

![Host screen: a steal attempt in progress, with the buzz queue below](docs/screenshots/host.png)

![The buzzer on a phone: open, your turn, waiting in the queue, correct](docs/screenshots/phones.png)

## Start it on the host laptop

1. **Get the files.** On GitHub press **Code > Download ZIP** and unzip it (right-click > Extract all),
   or run `git clone https://github.com/MehrabSD/quiz-buzzer.git`.
2. **Windows:** double-click **`start-windows.bat`**.
   Mac or Linux: run `./start-mac-linux.sh` in a terminal.
   - It needs [Node.js](https://nodejs.org) (the LTS version). If it is missing, the Windows script
     offers to install it for you; then run the script again.
   - The first run downloads two small packages, so it needs internet that one time.
3. The **host screen** opens in your browser. If Windows Firewall asks about Node.js, tick
   **both Private and Public networks** and click **Allow**.
4. Teams **scan the QR code** on the host screen, type their team name and tap **Join**.
   Several people in a team can join under the same team name; the team's earliest press counts.

Put the host screen on the projector, and press **Q** for a big QR code while teams are joining.

## Getting the phones connected

Phones open the page that the laptop serves, so they have to be able to reach the laptop.
Pick whichever fits the venue:

| Option | How | Good to know |
|---|---|---|
| **Same Wi-Fi** | Laptop and phones on one Wi-Fi network. Use the address on the host screen. | Fastest, and needs no internet. College and office Wi-Fi often blocks devices from talking to each other. If phones can't open the page, use another option. |
| **Hotspot** | Windows: *Settings > Network & internet > Mobile hotspot > On*. Phones join that hotspot. A spare phone's hotspot or a small travel router also works. | The Windows hotspot allows up to 8 devices; phone hotspots usually 5 to 10. A travel router handles big events. |
| **Internet link** | Double-click **`start-online-windows.bat`** (Mac/Linux: `./start-mac-linux.sh --tunnel`). | Phones can use mobile data or any Wi-Fi. Uses Cloudflare's free quick tunnel; the script offers to install the `cloudflared` tool the first time. The laptop needs internet, and the link changes each time you start it. |
| **Permanent web address** *(optional)* | Deploy to Render with the included `render.yaml` (see [below](#a-permanent-web-address-optional)). | Free plan; sleeps when unused, so open it a minute before the quiz. |

The ranking stays fair on every option: slower connections are compensated for, not penalised.

## Running the quiz

These are the rules the buzzer runs:

1. The host opens a question: every team's buzzer goes live.
2. Teams press their buzzer. The platform records who pressed first and keeps a **queue** of the
   teams waiting to answer, in the order they pressed.
3. The team at the top of the queue gets the first chance to answer, with a **countdown** (10 seconds
   by default) on the projector and on that team's phones.
4. If they answer correctly, the host marks it **correct**: they score and the question ends.
5. If they answer wrongly, or the time runs out, the chance **passes to the next team in the
   queue**, who can **steal** the question with a fresh countdown.
6. Teams can keep buzzing while another team answers to join the end of the queue. A team that
   got it wrong is out for that question. When no team is left, the question closes.

Keyboard shortcuts on the host screen (the buttons do the same):

| Key | Does |
|---|---|
| **Space** | Open the next question. While a question is running, press it twice, so a slip doesn't skip one. |
| **C** | The answering team is correct |
| **W** | The answering team is wrong; pass to the next team |
| **P** | Pause or resume the countdown (for example while you check an answer) |
| **L** | Lock or unlock the buzzers |
| **E** | End the question (no one scores) |
| **Z** | Undo the last mark: correct, wrong, time up or end question. Use it if you clicked the wrong one, or a team answered just as the time ran out. |
| **F** | Present mode for the projector: hides the controls, shows the scores |
| **Q** | Big QR code for joining |

Score corrections: use the **+** and **−** next to a team in the team list.

**Reading the question with the buzzers locked:** leave the buzzers locked while you read (they
lock by themselves when a question ends), then press Space to open them. A team that presses
before they open is locked out for a quarter of a second, so tapping again and again doesn't pay off.
If you would rather let teams interrupt you, press Space before you start reading.

## Settings

Open **Settings** on the host screen:

- **Time to answer**: seconds per turn; 0 means no time limit.
- **When time runs out, pass the question to the next team**: on by default. Turn it off to
  see "Time is up" and decide yourself.
- **Pressing too early**: the lockout for pressing before the buzzers open (off, 0.25 s, 0.5 s or 1 s).
- **Points**: correct answer, correct steal, and wrong answer or time up (use a negative number for a penalty).
- **Teams can use more than one phone**: turn it off for strictly one buzzer per team.
- **Light background**: for bright rooms, where projected dark colours look washed out.
- **Show timing details**: shows each press's network delay and clock-sync accuracy in the queue.
- **Another host laptop**: a link (and QR code) that opens the host screen on a second laptop.
  Keep it away from the players.
- **Reset scores** and **New game** (removes all teams).

## How the timing stays fair

Network delay differs from phone to phone: a few milliseconds on good Wi-Fi, hundreds on weak
mobile data, with random spikes. A buzzer that ranks presses by **arrival** therefore rewards the
best connection, not the fastest finger. This one doesn't:

1. **The press is timed on the phone**, using the touch event's own timestamp (when the finger
   hit the glass), on the phone's high-resolution clock.
2. **Every phone keeps its clock synced to the laptop's.** It pings the laptop every two seconds.
   Each round trip proves where the laptop's clock must be, and combining them cancels out random
   network delays.
3. **The laptop ranks presses by when they happened**, converted to its own clock. It is not
   fooled by when they arrive.
4. **It waits a moment before naming the first team**: just long enough for a slower phone's
   earlier press to arrive (usually well under half a second).
5. **Safety limits**: a phone can't claim more delay than its connection has actually shown, and
   a press stamped in the future counts as its arrival time. That stops both cheating and stale presses.

Tested with a simulation (`npm run simulate`). It ran five phones with clocks up to 10 seconds
wrong, on networks from strong Wi-Fi (3 ms) to weak 4G (150 ms, jittery, slower one way than
the other), pressing in random order:

| Presses were... | Ranked correctly by this app | Ranked correctly by arrival order |
|---|---|---|
| 30–70 ms apart | 25 of 25 rounds (all 250 pairs) | 0 of 25 rounds (75% of pairs) |
| 5–20 ms apart (practically a tie) | 94% of pairs | 59% of pairs |

Timing error was under 5 ms on Wi-Fi and 4G, and about 9 ms on the weak 4G link. That remaining
error comes from networks that are slower in one direction than the other, which no clock sync
can measure. The technical details are in [docs/how-it-works.md](docs/how-it-works.md).

## If something goes wrong

- **Phones can't open the address.** Check they are on the same Wi-Fi as the laptop. If they are,
  right-click **`windows-firewall-fix.bat`** and choose *Run as administrator*: it lets phones
  through Windows Firewall (ports 3000 to 3010). Still nothing? The Wi-Fi probably keeps devices
  apart; switch to a hotspot or the internet link.
- **The laptop restarted, or the window was closed.** Start it again. Teams and scores come back
  by themselves (they are saved for 6 hours) and the phones reconnect on their own. To start
  clean, use **New game**, or start the server with `--fresh`.
- **A phone's screen went dark.** It reconnects when it's unlocked. Ask players to keep their
  screen on. On the internet link the page keeps the screen awake by itself.
- **The host screen on another laptop asks for a password.** It is printed in the server window
  ("Host password"), or use the link under *Settings > Another host laptop*.
- **Port 3000 is busy.** The server picks the next free port automatically; the address on the host
  screen is always the right one.

Before the event, do a two-minute test at the venue with two phones.

## A permanent web address (optional)

Want one fixed link instead of running the laptop as the server? This repository includes
`render.yaml` for Render's free plan. On [render.com](https://render.com) choose
**New > Blueprint** and pick this repository. Open `https://<your-app>.onrender.com/host` and enter
the host password: the `HOST_KEY` value under *Environment* in the Render dashboard. Free
services sleep after 15 idle minutes and take about a minute to wake, so open the host screen
before the quiz starts.

## For developers

```
npm test            # 60 tests: game rules, clock sync, server, fairness over real WebSockets
npm run simulate    # the fairness simulation above (--rounds=40 --min-gap=5 --max-gap=20)
npm start           # the server alone; flags: --open --tunnel --fresh --port=N
```

| Path | What it is |
|---|---|
| `server.js` | HTTP + WebSocket server, host password, saving, QR codes, startup |
| `src/game.js` | The game rules: teams, ranking, queue, turns, steals, scoring, undo |
| `src/network.js` | Finds the laptop's address for the QR code |
| `src/tunnel.js` | The optional internet link (cloudflared) |
| `public/js/clocksync.js` | Clock synchronisation, shared by the phones and the tests |
| `public/js/connection.js` | Reconnecting WebSocket + sync pings, used by both pages |
| `public/index.html`, `public/js/player.js` | The phone buzzer |
| `public/host.html`, `public/js/host.js` | The host screen |
| `scripts/simulate.js` | Fairness simulation with simulated phones and networks |

No build step, and two small runtime dependencies (`ws`, `qrcode-generator`). Needs Node.js 18 or newer.

## Credits and license

MIT licensed (see `LICENSE`). Display font: Big Shoulders Display, by The Big Shoulders Project
Authors, under the SIL Open Font License 1.1 (`public/fonts/OFL-LICENSE.txt`).
