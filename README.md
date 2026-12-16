<p align="center">
  <img src="logo_berkhan.jpg" alt="Berkhan: The Game" width="640">
</p>

<p align="center"><b>Stone House · One Night · Saint Verity Asylum</b><br>
A multiplayer horror game by <b>Bruh Studios</b>.<br>
Runs in the browser, on desktop and on phones.</p>

<p align="center"><a href="https://sadece1eren.github.io/Game-Experiment/"><b>▶ Play it now</b></a></p>

---

## The night

It's 23:47. The radio died an hour ago, and something has been walking around the stone house since.

Out in the fog, things wearing **Berkhan's** face and Berkhan's black suit are looking for you. They freeze when your flashlight is on them and sprint the moment you look away. **Amajoun**, the man in the glasses, stands just out of sight and calls more of them in. Stare him down and he leaves; look away and they come.

The night is played as a linear story in six chapters:

The night opens with a short cutscene (skip it with any key): the drive in, the storm, the man in the road, the crash.

1. **The Stone House**: find the flashlight.
2. **The Note**: read what was left by the door.
3. **The Humming**: find and break Amajoun's three totems.
4. **The Road**: get to the car and drive to the asylum on the hill.
5. **The Asylum**: inside Saint Verity, find the ward key, open the ward door, and run when the power dies.
6. **The Tower**: out the back and up the hill to the radio tower before dawn.

## Features

- **Co-op multiplayer for up to four.** Everyone shares the same world, story progress, weather and car: one drives, three ride. When everyone leaves, the night starts over fresh.
- **Saint Verity Asylum.** A gothic brick asylum with twin spired towers and an iron gate. Inside: a two-storey lobby, a long tiled corridor of cells, a records office, an operating theatre and a dormitory ward, lit by flickering fluorescent tubes until the power dies.
- **Body-cam feel.** The head bob isn't a loop. It comes from every footstep, your speed, how fast you turn, stopping, backing up, slopes and how out of breath you are. A chest-mounted flashlight swings behind your turns, and night vision drains your battery.
- **Real hands, only when needed.** Hands appear only when you hit, grab, switch the light, get hurt or raise the rifle, then they're gone.
- **The Jeep.** A rusted old army Jeep with four seats, a working five-speed gearbox (it drops to neutral when you coast, upshifts early when you cruise), a synthesized six-cylinder engine, brake and reverse lights, suspension that bounces over ruts, and headlights that cast shadows and catch the rain. Inside: long wipers you can hear, rain that beads and streaks on the glass, glowing gauges, vents, a gear readout and your hands on the wheel.
- **Two antagonists.** Berkhan has a sculpted 3D face from his photo and a taller, gaunt body; Amajoun is built from his photo too.
- **Three towers, three stories.** The ranger's fire lookout, the burned-out Lookout 2 with candles at its feet, and a hunter's deer stand with a tape still in the recorder. Each has its own documents, and every one you find goes to your journal.
- **Did you see that?** Very rare hallucinations at quiet moments, so you can never be sure what was real.
- **A living world.** Hills, lakes, forests, a cemetery, chapel ruins, a scarecrow field and a radio tower. Deer, rabbits, sheep, horses and crows react to you and to the Berkhans.
- **A real thunderstorm.** It builds and eases off over the night. Lightning bolts light up the sky and the fog and throw hard shadows, and sometimes the flash shows you someone standing in the trees. Storm, bolts and thunder are in sync for every player.
- **Small horrors everywhere.** MISSING posters on the trees, eyes in the dark that go out when you light them, footsteps that copy yours, knocking at the door, a music box somewhere in the fog, statues that turn when you're not looking.
- **Synthesized 3D sound.** Everything is generated live with Web Audio: positional screams and footsteps, reverb, a heartbeat that speeds up with danger, whispers.
- **A camcorder that reacts.** Rain beads on the lens, the iris opens up in the dark (and gets noisier) and clamps down in lightning, the focus hunts when you step inside, and headlights flare across the picture. A small map in the corner points to your objective.
- **A found-footage HUD.** Outlast-style camcorder overlay with REC, timecode, battery and zoom, plus a small health bar with heart rate, EKG and STABLE / INJURED / CRITICAL states, bleeding and concussion warnings.
- **Fighting back.** Your fists, and a rifle with limited ammo.
- **Phone support.** On-screen thumbstick and buttons on iPhone, iPad and Android, with lighter graphics.

## How to play

Open **https://sadece1eren.github.io/Game-Experiment/** in a modern browser (Chrome, Edge, Firefox or Safari), on a computer or a phone. Send the same link to your friends and you're in the same night together. Headphones recommended.

### Controls: desktop

| Key | Action |
| --- | --- |
| `W` `A` `S` `D` | Move. In the car: `W` drives at an easy pace, `S` brakes, then reverses |
| `Shift` | Run. In the car: hold with `W` for full throttle |
| `Space` | Jump |
| Mouse | Look (orbit the camera in the car) |
| Left click | Hit or shoot |
| Right click (hold) | Zoom the camera |
| `F` | Flashlight |
| `N` | Night vision (drains the battery fast) |
| `Tab` | Show where to go for a few seconds |
| `E` | Use, read, pick up, get in/out of the car |
| `L` | Headlights (driver) |
| `V` | Car: inside (cockpit) or outside view |
| `H` | Car horn |
| `R` | Put a stuck car back on the road |
| `1` | Hands |
| `2` | Rifle (mouse wheel swaps) |
| `Q` | Field journal (inventory, controls, survivors, settings) |
| `Esc` | Pause (when you're playing alone) |
| `T` | First/third person |

### Controls: phone and tablet

Hold the phone sideways.

- **Left thumb:** the thumbstick appears wherever you touch. Push it all the way to run. In the car, a light push cruises, pushing to the edge floors it, and pulling back brakes or reverses.
- **Right thumb:** drag anywhere to look around.
- **Buttons:** hit/shoot, swap hands/rifle, jump, flashlight and headlights. The use button shows what it will do (for example "Take the flashlight" or "Drive").
- **Top center:** journal and camera view (in the car: inside or outside view).
- **NV:** night vision. **↺** appears if the car gets stuck.
- **Tap the objective** (top left) to see where to go.

## Settings

Open the journal (`Q`, or 📓 on a phone) to change look speed, head bob, brightness, field of view, volume, HUD size, render scale, a frame cap (30/60) and the map. The journal fades back while you drag a slider so you can see the change. Settings are remembered on each device.

## Multiplayer

Everyone who opens the game connects to the same multiplayer server, a small Node.js WebSocket relay (`server.js`) hosted on Render. Up to four players fit in one night; a fifth plays alone. If nobody has played for a while, the first connection can take up to ~45 seconds while the server wakes up.

The server only relays messages: player updates, door and totem changes, car state, gunshots, story progress, weather, thunder and the car horn. Each player's game builds the world from the same seed, so everyone sees the same map.

## Tech

- [Three.js](https://threejs.org/) r160 (loaded from jsDelivr)
- Web Audio API: every sound is synthesized, with no audio files
- Vanilla JavaScript and CSS, in a single self-contained HTML file. Face textures and the logo are embedded.
- Seeded procedural terrain and world generation, so every player sees the same world
- Node.js + [`ws`](https://github.com/websockets/ws) for the multiplayer relay

## Known limitations

- Berkhans, Amajoun and the animals are simulated separately for each player.

## Credits

<p align="center"><img src="bruh_studios.png" alt="Bruh Studios" width="160"></p>

**Bruh Studios**

Berkhan and Amajoun appear as themselves.
