## Delta-V Racing

🏆 **Honorable Mention winner, Reddit's "Games with a Hook" Hackathon** — selected from 3000+ entries.

Old-school graph-paper vector racing, rebuilt as a real-time Reddit game. Build tracks, challenge the community, and climb the leaderboard.

Delta-V Racing is a real-time take on the classic pencil-and-paper game *Racetrack* (aka Vector Racer). Your car carries real inertia — velocity persists frame to frame, and you can only nudge it by a limited amount each turn — so you have to plan your braking like a real driver instead of just steering toward the finish. A HUD projects your velocity ~1 second ahead so you can see the crash coming before it happens.

Wall collisions are physically simulated with Matter.js: impact angle and speed determine the outcome, from a glancing scrub-and-deflect to a head-on wreck, and the velocity change on impact is what actually damages you. A well-judged wall-slide through a corner is intentional and rewarded, not a bug.

Players encode their own tracks and share them with the Reddit community; the community votes, and the top track becomes the daily challenge, with credit going to its creator.

### Stack

- [Devvit](https://developers.reddit.com/): Reddit's developer platform, for building and deploying the game
- [Phaser 4](https://phaser.io/): 2D game engine, driving rendering and the Matter.js-based collision physics
- [Vite](https://vite.dev/): Compiles the webview
- [Hono](https://hono.dev/): Backend logic
- [TypeScript](https://www.typescriptlang.org/): Type safety across client, server, and shared code

## Getting Started

> Make sure you have Node 22 downloaded on your machine before running!

1. Clone this repo and run `npm install`
2. Run `npm run login` to connect your CLI to Reddit developers
3. Run `npm run dev` to start a live playtest session

## Commands

- `npm run dev`: Starts a development server where you can develop your application live on Reddit.
- `npm run build`: Builds your client and server projects
- `npm run deploy`: Uploads a new version of your app
- `npm run launch`: Publishes your app for review
- `npm run login`: Logs your CLI into Reddit
- `npm run type-check`: Type checks, lints, and prettifies your app

## Credits

Built on the [Devvit Phaser template](https://github.com/phaserjs/template-vite-ts) — thanks to the Phaser team for providing a great starting point.
