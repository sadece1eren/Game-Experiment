<p align="center">
  <img src="assets/logo_berkhan.jpg" alt="Berkhan: The Game" width="640">
</p>
 
<p align="center"><b>Stone House · One Night</b><br>
A low-poly multiplayer horror game by <b>Bruh Studios</b>.<br>
Runs in the browser, on desktop and on phones.</p>
 
<p align="center"><a href="https://sadece1eren.github.io/Game-Experiment/"><b>▶ Play it now</b></a></p>
 
---
 
## The night
 
It's 23:47. The radio died an hour ago, and something has been walking around the stone house since.
 
Out in the fog, things wearing **Berkhan's** face and Berkhan's black suit are looking for you. They freeze when your flashlight is on them and sprint the moment you look away. **Amajoun**, the man in the glasses, stands just out of sight and calls more of them in. Stare him down and he leaves; look away and they come.
 
The night is played as a linear story in four chapters:
 
1. **The Stone House**: find the flashlight.
2. **The Note**: read what was left by the door.
3. **The Humming**: find and break Amajoun's three totems.
4. **The Road**: get to the car and drive to the radio tower before dawn.
 
## Features
 
- **Co-op multiplayer.** Everyone in a session shares the same world, story progress, weather and car. Drive while your friend rides in the passenger seat.
- **Two hand-modeled antagonists.** Berkhan and Amajoun are built from real photos: low-poly bodies, real faces.
- **A living world.** Hills, lakes, forests, a cemetery, chapel ruins, a scarecrow field and a radio tower. Deer, rabbits, sheep, horses and crows react to you and to the Berkhans.
- **A rain-soaked thunderstorm**, with lightning and thunder in sync for every player.
- **Synthesized 3D sound.** Everything is generated live with Web Audio: positional screams and footsteps, reverb, a heartbeat that speeds up with danger, whispers.
- **A found-footage HUD.** A camcorder REC readout, a live pulse monitor, flashlight battery cells, VHS tracking glitches, and blood when you're hurt.
- **Building and fighting.** Mine and place blocks, chop trees, and carry a rifle with limited ammo.
- **Phone support.** On-screen thumbstick and buttons on iPhone, iPad and Android, with lighter graphics.
 
## How to play
 
Open **https://sadece1eren.github.io/Game-Experiment/** in a modern browser (Chrome, Edge, Firefox or Safari), on a computer or a phone. Send the same link to your friends and you're in the same night together. Headphones recommended.
 
### Controls: desktop
 
| Key | Action |
| --- | --- |
| `W` `A` `S` `D` | Move (drive in the car) |
| `Shift` | Run |
| `Space` | Jump |
| Mouse | Look (orbit the camera in the car) |
| Left click | Hit, mine, chop, shoot |
| Right click | Place block |
| `F` | Flashlight |
| `E` | Use, read, pick up, get in/out of the car |
| `L` | Headlights (driver) |
| `1` `2` `3` | Stone, wood, leaves |
| `4` | Rifle |
| `Q` | Field journal (inventory, controls, survivors) |
| `T` | First/third person |
 
### Controls: phone and tablet
 
Hold the phone sideways.
 
- **Left thumb:** the thumbstick appears wherever you touch. Push it all the way to run; in the car it's gas, brake and steering.
- **Right thumb:** drag anywhere to look around.
- **Buttons:** hit/shoot, place block, jump, flashlight and headlights. The use button shows what it will do (for example "Take the flashlight" or "Drive").
- **Top center:** journal and camera view.
 
## Multiplayer
 
Everyone who opens the game connects to the same multiplayer server, a small Node.js WebSocket relay (`server.js`) hosted on Render. If nobody has played for a while, the first connection can take up to ~45 seconds while the server wakes up.
 
The server only relays messages: player updates, world edits, car state, gunshots, story progress and thunder. Each player's game builds the world from the same seed, so everyone sees the same map.
 
## Tech
 
- [Three.js](https://threejs.org/) r160 (loaded from jsDelivr)
- Web Audio API: every sound is synthesized, with no audio files
- Vanilla JavaScript and CSS, in a single self-contained HTML file. Face textures and the logo are embedded.
- Seeded procedural terrain and world generation, so every player sees the same world
- Node.js + [`ws`](https://github.com/websockets/ws) for the multiplayer relay
 
## Known limitations
 
- Berkhans, Amajoun and the animals are simulated separately for each player.
- The server doesn't store world history, so players who join late won't see blocks or trees changed before they arrived.
 
## Credits
 
**Bruh Studios**
 
Berkhan and Amajoun appear as themselves.
