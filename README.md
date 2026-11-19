# Collage

**Zoom into any photo and see where every new pixel came from.**

Collage revives fractal image coding (Barnsley; Jacquin, 1992) on WebGPU. Its
zoom invents detail the way an AI upscaler does, but every invented pixel is a
shrunk copy of a specific region of the same photo (*provenance*), and the
encoder measures how well that copy fits (*confidence*). AI upscalers offer
neither.

Entry for **Kiroween 2026, Resurrection category**.

## Honest limits

- Collage's zoom is less pretty than an AI upscaler's.
- Its detail is invented too — just traceable. No method recovers detail the
  camera never captured.
- Confidence claims are only as strong as the confidence study supports.

## Status

Early development. No application code yet; see
[`docs/current-state.md`](docs/current-state.md) for the live status.

## Documentation

- Design brief: [`docs/briefs/fractal-webgpu.md`](docs/briefs/fractal-webgpu.md)
- Architecture: [`docs/architecture.md`](docs/architecture.md)
- Decisions: [`docs/decisions/`](docs/decisions/)
- How the project is built with Kiro: [`docs/kiro/handoff.md`](docs/kiro/handoff.md)

## Built with Kiro

This project is built using [Kiro](https://kiro.dev). The `.kiro/` directory
(steering, hooks, custom agents, MCP config) is part of the repository on
purpose.

## Licence

MIT © Jethro Tan — see [`LICENSE`](LICENSE).
