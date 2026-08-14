import { Scene, GameObjects } from 'phaser';
import { buildTrackTexture, drawBarriersOnCanvas } from '../track/TrackCanvasRenderer';
import { type GhostMove, type GhostData, serializeGhost, deserializeGhost } from '../track/GhostData';
import { NEON_GREEN } from '../track/TrackSkin';
import { TRACK_REGISTRY, STANDARD_TRACKS, type TrackEntry } from '../tracks/trackRegistry';
import { type PlacedPiece, trackBounds } from '../track/TrackLayout';
import { intersectsBarrier, pointInsideBarrier } from '../track/TrackCollision';
import { CORRIDOR } from '../track/TrackGeometry';
import type { TrackMarker } from '../track/convertGmsTrack';
import { username, isLoggedIn } from '../devvitContext';
import { fetchOrGenerateAiGhost, generateAndUploadAiGhosts, removeAiGhosts } from '../track/AiGhost';
import { verifyMineTrack, markLocalDraftVerified } from '../track/TrackUpload';
import { PhaserStarField } from '../starfield';
import { drawMiniCar } from '../track/CarShape';
import { playCrash, playCheckpoint, playFinish, playPersonalBest, playPickMove, isSfxMuted, setSfxMuted } from '../audio/Sfx';
import { logEvent } from '../track/Telemetry';

// ── Grid / camera constants ────────────────────────────────────────────────────
const gridPx = 24;

// The race grid itself is stationary, but the starfield drifts slowly on its
// own for a "grid drifting through space" feel — opposite direction from the
// scrolling background grid on the splash/ModeSelect screens (GRID_DX/GRID_DY
// there are -3/-8 px/s). Note: PhaserStarField SUBTRACTS its drift offset from
// star position while ModeSelect ADDS its grid offset to line position, so
// matching (not negating) GRID_DX/GRID_DY here is what makes the two actually
// drift opposite ways on screen.
const STARFIELD_DRIFT_X = -3;
const STARFIELD_DRIFT_Y = -8;

// How long the finish flash + camera zoom-out/in take before the win dialog
// appears (550ms zoom-out + 450ms zoom-in — the longer of the two finish effects).
const WIN_DIALOG_DELAY_MS = 1000;

// Tint + trail colour assigned to each racing ghost slot (up to 3).
const GHOST_COLORS = [
  { tint: 0x44aaff, trail: 0x44dddd }, // cyan-blue
  { tint: 0xffaa33, trail: 0xff9933 }, // amber
  { tint: 0xcc55ff, trail: 0xaa44cc }, // violet
] as const;

type GhostState = {
  data:      GhostData;
  carImg:    GameObjects.Image;
  glowImg:   GameObjects.Arc;
  trailGfx:  GameObjects.Graphics;
  trailSegs: TrailSeg[];
  gx:        number;
  gy:        number;
  moveIdx:   number;
  tint:      number;
  trailTint: number;
};

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5.0;

type MmSnap = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left' | 'minimized';

function migrateMmSnap(v: string | null): MmSnap {
  if (v === 'top')    return 'top-right';
  if (v === 'bottom') return 'bottom-right';
  const valid: MmSnap[] = ['top-right', 'top-left', 'bottom-right', 'bottom-left', 'minimized'];
  return valid.includes(v as MmSnap) ? (v as MmSnap) : 'top-right';
}

// Trail culling: keep at most TRAIL_FADE_START + TRAIL_FADE_LEN segments.
// Newest TRAIL_FADE_IN_LEN segments ramp in; oldest fade out over TRAIL_FADE_LEN steps.
const TRAIL_FADE_IN    =   4;
const TRAIL_FADE_START = 100;
const TRAIL_FADE_LEN   =  20;
const TRAIL_MAX        = TRAIL_FADE_START + TRAIL_FADE_LEN;

type TrailSeg = {
  fromGX: number; fromGY: number;
  toGX:   number; toGY:   number;
  color:  number;
  crash:  boolean;
};

function trailFade(age: number): number {
  const fadeIn = Math.min(1, (age + 1) / TRAIL_FADE_IN);
  if (age < TRAIL_FADE_START) return fadeIn;
  return fadeIn * Math.max(0, 1 - (age - TRAIL_FADE_START) / TRAIL_FADE_LEN);
}

function pushTrailSeg(segs: TrailSeg[], seg: TrailSeg): void {
  segs.push(seg);
  while (segs.length > TRAIL_MAX) segs.shift();
}

function redrawTrailGfx(gfx: GameObjects.Graphics, segs: TrailSeg[]): void {
  gfx.clear();
  const n = segs.length;
  for (let i = 0; i < n; i++) {
    const fade = trailFade(n - 1 - i); // age 0 = newest
    if (fade <= 0) continue;
    const { fromGX, fromGY, toGX, toGY, color, crash } = segs[i];
    const lineAlpha = (crash ? 0.30 : 0.45) * fade;
    const fromWX = fromGX * gridPx, fromWY = fromGY * gridPx;
    const toWX   = toGX   * gridPx, toWY   = toGY   * gridPx;
    gfx.lineStyle(4, color, lineAlpha);
    gfx.beginPath();
    gfx.moveTo(fromWX, fromWY);
    gfx.lineTo(toWX, toWY);
    gfx.strokePath();
    if (!crash) {
      gfx.fillStyle(color, 0.55 * fade);
      gfx.fillCircle(fromWX, fromWY, 3);
    }
  }
}


export class Game extends Scene {
  // Track data set from init()
  private trackEntry!:  TrackEntry;
  private trackPieces!: PlacedPiece[];
  private trackMarkers!: TrackMarker[];
  private startWX = 0;
  private startWY = 0;
  private mineTrackId: string | null = null;

  // Turn-based state
  private gx                 = 0;
  private gy                 = 0;
  private velX               = 1;
  private velY               = 0;
  private turn               = 0;
  private crashes            = 0;
  private picking            = false;
  private crashing           = false; // true while crash animation is running
  private pendingForcedCrash = false; // true during the X-display pause after commitMove

  // Pan / zoom state
  private dragStartX     = 0;
  private dragStartY     = 0;
  private dragScrollX    = 0;
  private dragScrollY    = 0;
  private isDragging     = false;
  private touches        = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private pinchStartZoom = 0;

  // Phaser objects
  private carImg!:   GameObjects.Image;
  private velGfx!:   GameObjects.Graphics;
  private pickGfx!:  GameObjects.Graphics;
  private dotGfx!:   GameObjects.Graphics;
  private trailGfx!:  GameObjects.Graphics;
  private trailSegs:  TrailSeg[] = [];

  // Ghost recording
  private ghostMoves:   GhostMove[] = [];
  private currentGhost: GhostData | null = null;

  // Ghost playback — one entry per racing opponent, up to 3.
  private ghostStates:      GhostState[] = [];
  private pendingGhosts:    GhostData[] | null = null; // set by init(), consumed by createInner()
  private originalGhosts:   GhostData[] | null = null; // retained for restart
  private returnTab:        string | null = null;       // tab to restore on Exit
  private shownCoachTurns:  Set<number> = new Set();   // prevents re-showing coach dialogs

  // DOM HUD — immune to Phaser camera zoom/scroll (setScrollFactor(0) only prevents scroll, not zoom)
  private topBarEl:   HTMLElement | null = null;
  private hudDiv:     HTMLElement | null = null;
  private turnValEl:  HTMLElement | null = null;
  private crashValEl: HTMLElement | null = null;
  private scoreValEl: HTMLElement | null = null;
  private dvValEl:    HTMLElement | null = null;

  // Minimap state — persisted across sessions
  private mmSnap:        MmSnap = migrateMmSnap(localStorage.getItem('dv-mm-snap'));
  private mmLastVisible: MmSnap = 'top-right';
  private mmContainer:   HTMLElement | null = null;
  private mmRestoreBtn:  HTMLElement | null = null;

  // Checkpoint / finish state
  private markerImgList:     GameObjects.Image[]    = [];
  private checkpointIndices: number[]               = [];
  private checkpointTouched: boolean[]              = [];
  private finishIndex        = -1;
  private finishActive       = false;
  private won                = false;
  private finishIsStartPos   = false; // finish marker sits on the start tile (loop tracks) — skip the early-finish warning there
  private finishEarlyWarned  = false; // avoid re-toasting every frame while the car lingers on the finish tile

  // Last move origin/target — used by triggerWin to compute finesse fraction.
  private moveFromWX = 0;
  private moveFromWY = 0;
  private moveToWX   = 0;
  private moveToWY   = 0;

  // Mouse hover state during picking phase (null = no target under cursor).
  private hoverTarget: { tx: number; ty: number; valid: boolean } | null = null;

  // RAF id for the picker animation loop (dot pulse, danger glow).
  private pickRafId = 0;
  // RAF id for the checkpoint proximity-pulse loop (Phaser's own update() is
  // unreliable in this environment — see feedback_phaser4_workarounds memory).
  private checkpointPulseRafId = 0;

  // Pause menu
  private paused           = false;
  private savedTweenScale  = 1;
  private savedTimeScale   = 1;
  private pauseOverlayEl:   HTMLElement | null = null;
  private finishOverlayEl:  HTMLElement | null = null;
  private viewTrackBackBtn: HTMLElement | null = null;

  // Minimap — plain DOM <canvas> fixed to the viewport, immune to Phaser camera effects
  private minimapCanvas:   HTMLCanvasElement        | null = null;
  private minimapCtx:      CanvasRenderingContext2D | null = null;
  private minimapTrackImg: ImageData                | null = null;
  private mmW  = 0;
  private mmH  = 0;
  private mmWL = 0;
  private mmWT = 0;
  private mmWW = 0;
  private mmWH = 0;

  constructor() { super('Game'); }

  init(data?: { trackId?: string; track?: TrackEntry; ghosts?: GhostData[]; mineTrackId?: string; returnTab?: string }) {
    const entry: TrackEntry = data?.track
      ?? TRACK_REGISTRY.get(data?.trackId ?? '')
      ?? TRACK_REGISTRY.values().next().value!;
    this.trackEntry    = entry;
    this.trackPieces   = entry.pieces;
    this.trackMarkers  = entry.markers;
    this.startWX       = entry.startX;
    this.startWY       = entry.startY;
    this.mineTrackId    = data?.mineTrackId ?? null;
    this.pendingGhosts  = data?.ghosts ?? this.originalGhosts ?? null;
    if (data?.ghosts)   this.originalGhosts = data.ghosts;
    if (data?.returnTab !== undefined) this.returnTab = data.returnTab;
  }

  preload() {
    const keys = [
      'tile_finish_0', 'tile_finish_1',
      'tile_checkpoint_0', 'tile_checkpoint_1',
      'tile_checkpoint_circle_0', 'tile_checkpoint_circle_1',
    ];
    for (const key of keys) {
      if (!this.textures.exists(key)) {
        this.load.image(key, `assets/markers/${key}.png`);
      }
    }
  }

  create() {
    try {
      this.createInner();
    } catch (e) {
      console.error('[Game] create threw:', e);
      this.add.text(20, 20, 'ERROR:\n' + String(e), {
        fontSize: '14px', color: '#ff4444', wordWrap: { width: 400 },
      });
    }
  }

  private createInner() {
    this.cameras.main.setBackgroundColor(0x0a0a16);

    buildTrackTexture(this, this.trackPieces, NEON_GREEN);

    // Snap starting position to nearest grid intersection.
    this.gx   = Math.round(this.startWX / gridPx);
    this.gy   = Math.round(this.startWY / gridPx);
    this.velX = 0;
    this.velY = 0;
    this.turn = 0;
    this.crashes = 0;
    this.picking = false;
    this.shownCoachTurns = new Set();

    new PhaserStarField(this, {
      depth: -10, parallax: 0.08, texKey: 'starfield_game',
      driftX: STARFIELD_DRIFT_X, driftY: STARFIELD_DRIFT_Y,
    });

    this.dotGfx   = this.add.graphics().setDepth(-1);
    this.drawGrid();
    this.ghostMoves   = [];
    this.currentGhost = null;
    this.ghostStates  = [];
    this.trailSegs    = [];
    this.trailGfx = this.add.graphics().setDepth(3);

    this.makeSpark();
    this.makeCarTexture();
    this.makeGhostTextures();

    if (this.mineTrackId) {
      // Draft proof-of-solvability run — no ghosts
    } else if (this.pendingGhosts) {
      this.initGhosts(this.pendingGhosts);
    } else {
      this.fetchPersonalBest();
    }

    this.addTrackMarkers();

    const startWX = this.gx * gridPx;
    const startWY = this.gy * gridPx;

    this.carImg  = this.add.image(startWX, startWY, 'car').setAngle(this.trackEntry.startHeading ?? 90).setDepth(10);
    this.velGfx  = this.add.graphics().setDepth(8);
    this.pickGfx = this.add.graphics().setDepth(9);
    this.startCheckpointPulse();

    this.cameras.main.setZoom(1.2);
    this.cameras.main.centerOn(startWX, startWY);
    this.updateHud();

    // Enable a second pointer so Phaser tracks two simultaneous touches for pinch.
    this.input.addPointer(1);

    // Mouse-wheel zoom (desktop). Use ptr.deltaY to avoid Phaser 3/4 param-order differences.
    this.input.on('wheel', (ptr: Phaser.Input.Pointer) => {
      if (!ptr.deltaY) return;
      const z    = this.cameras.main.zoom;
      const next = z * (ptr.deltaY > 0 ? 1 / 1.12 : 1.12);
      this.cameras.main.setZoom(Math.min(Math.max(next, MIN_ZOOM), MAX_ZOOM));
      this.updateHud();
    });

    // pointerdown: start pinch (2 fingers) or record drag origin (1 finger).
    this.input.on('pointerdown', (ptr: Phaser.Input.Pointer) => {
      // DOM pause overlay intercepts its own clicks; just guard game input.
      if (this.paused) return;
      this.touches.set(ptr.id, { x: ptr.x, y: ptr.y });

      if (this.touches.size >= 2) {
        const [a, b] = [...this.touches.values()];
        if (!a || !b) return;
        this.pinchStartDist = Math.hypot(b.x - a.x, b.y - a.y);
        this.pinchStartZoom = this.cameras.main.zoom;
        this.isDragging     = true;
        this.cameras.main.stopFollow();
        return;
      }

      if (!this.picking) return;
      this.isDragging = false;
      this.dragStartX = ptr.x;
      this.dragStartY = ptr.y;
    });

    // pointermove: pinch-zoom (2 touches) or pan (1 touch, drag confirmed).
    this.input.on('pointermove', (ptr: Phaser.Input.Pointer) => {
      if (this.touches.has(ptr.id)) this.touches.set(ptr.id, { x: ptr.x, y: ptr.y });

      if (this.touches.size >= 2) {
        const [a, b] = [...this.touches.values()];
        if (!a || !b) return;
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        if (this.pinchStartDist === 0) {
          // pointerdown for the 2nd finger was missed — init pinch here.
          this.pinchStartDist = dist;
          this.pinchStartZoom = this.cameras.main.zoom;
        } else {
          const next = this.pinchStartZoom * dist / this.pinchStartDist;
          this.cameras.main.setZoom(Math.min(Math.max(next, MIN_ZOOM), MAX_ZOOM));
          this.updateHud();
        }
        return;
      }

      // Mouse hover (no button pressed, no active touch) — highlight target under cursor.
      if (this.picking && !ptr.isDown && this.touches.size === 0) {
        this.updateHover(ptr);
        return;
      }

      if (!this.picking || !ptr.isDown) return;
      const dx = ptr.x - this.dragStartX;
      const dy = ptr.y - this.dragStartY;
      if (!this.isDragging && Math.abs(dx) + Math.abs(dy) > 6) {
        this.isDragging  = true;
        this.dragScrollX = this.cameras.main.scrollX;
        this.dragScrollY = this.cameras.main.scrollY;
        this.cameras.main.stopFollow();
      }
      if (this.isDragging) {
        const z = this.cameras.main.zoom;
        this.cameras.main.setScroll(
          this.dragScrollX - dx / z,
          this.dragScrollY - dy / z,
        );
      }
    });

    // pointerup: on pinch end, reset pan baseline for remaining finger.
    this.input.on('pointerup', (ptr: Phaser.Input.Pointer) => {
      const wasPinching = this.touches.size >= 2;
      this.touches.delete(ptr.id);

      if (wasPinching) {
        this.isDragging     = true;
        this.pinchStartDist = 0;
        // If one finger remains, re-anchor pan to its current position so any
        // subsequent pointermove doesn't jump using the pre-pinch baseline.
        const remaining = [...this.touches.values()][0];
        if (remaining) {
          this.dragStartX  = remaining.x;
          this.dragStartY  = remaining.y;
          this.dragScrollX = this.cameras.main.scrollX;
          this.dragScrollY = this.cameras.main.scrollY;
        }
        return;
      }

      if (!this.picking) return;
      if (!this.isDragging) this.handlePick(ptr);
      this.isDragging = false;
    });

    this.addPauseUI();
    this.addMinimap();
    this.addShiftSlow();

    // Show pre-race lineup, then start.
    this.showPreRaceDialog(() => {
      logEvent('race_started');
      this.time.delayedCall(120, () => { this.framePicker(); });
    });
  }


  private addMinimap(): void {
    // Compute pixel-accurate barrier bounds by rendering to a small probe canvas
    // and scanning for drawn pixels.  trackBounds() is too conservative — it
    // extends outerR in all four directions from each piece center even though a
    // corner arc only occupies one quadrant, leaving large empty margins.
    const loose      = trackBounds(this.trackPieces);
    const loosePad   = 60;
    const lWL = loose.x - loosePad, lWT = loose.y - loosePad;
    const lWW = loose.width + loosePad * 2, lWH = loose.height + loosePad * 2;
    const probeScale = Math.min(1.0, 512 / Math.max(lWW, lWH));
    const probeW     = Math.ceil(lWW * probeScale);
    const probeH     = Math.ceil(lWH * probeScale);

    const probe = document.createElement('canvas');
    probe.width  = probeW;
    probe.height = probeH;
    const pc = probe.getContext('2d')!;
    pc.fillStyle = '#000000';
    pc.fillRect(0, 0, probeW, probeH);
    drawBarriersOnCanvas(pc, this.trackPieces, lWL, lWT, probeScale, probeScale, 0, 0, '#ffffff', 3);

    const { data } = pc.getImageData(0, 0, probeW, probeH);
    let pxMin = probeW, pyMin = probeH, pxMax = 0, pyMax = 0;
    for (let y = 0; y < probeH; y++) {
      for (let x = 0; x < probeW; x++) {
        if (data[(y * probeW + x) * 4] > 0) {
          if (x < pxMin) pxMin = x;
          if (x > pxMax) pxMax = x;
          if (y < pyMin) pyMin = y;
          if (y > pyMax) pyMax = y;
        }
      }
    }

    // Fall back to loose bounds if scan found nothing (shouldn't happen).
    if (pxMin > pxMax || pyMin > pyMax) {
      pxMin = 0; pyMin = 0; pxMax = probeW - 1; pyMax = probeH - 1;
    }

    // Expand to cover every checkpoint, the finish line, and the car's start
    // position too — all of these can be dragged away from the track
    // geometry in the editor, so the barrier-only pixel scan above isn't
    // guaranteed to include them.
    const expandFor = (wx: number, wy: number) => {
      const px = (wx - lWL) * probeScale;
      const py = (wy - lWT) * probeScale;
      pxMin = Math.min(pxMin, px); pxMax = Math.max(pxMax, px);
      pyMin = Math.min(pyMin, py); pyMax = Math.max(pyMax, py);
    };
    for (const m of this.trackMarkers) {
      if (m.kind !== 'checkpoint' && m.kind !== 'finish') continue;
      expandFor(m.x, m.y);
    }
    expandFor(this.startWX, this.startWY);

    const mmBorder = 12; // world-pixel border around actual barriers
    this.mmWL = lWL + pxMin / probeScale - mmBorder;
    this.mmWT = lWT + pyMin / probeScale - mmBorder;
    this.mmWW = (pxMax - pxMin) / probeScale + mmBorder * 2;
    this.mmWH = (pyMax - pyMin) / probeScale + mmBorder * 2;
    const MAX_MM_W = 200;
    const MAX_MM_H = 150;
    const scaleToFit = Math.min(MAX_MM_W / this.mmWW, MAX_MM_H / this.mmWH);
    this.mmW = Math.round(this.mmWW * scaleToFit);
    this.mmH = Math.round(this.mmWH * scaleToFit);

    // ── Container (positions the minimap; canvas + controls live inside) ────────
    this.mmLastVisible = this.mmSnap === 'minimized' ? 'top-right' : this.mmSnap;

    const container = document.createElement('div');
    container.style.cssText = [
      'position:fixed', 'z-index:1000',
      'border:1px solid rgba(102,102,170,0.8)', 'border-radius:4px',
      'overflow:hidden', 'touch-action:none',
    ].join(';');

    const canvas = document.createElement('canvas');
    canvas.width  = this.mmW;
    canvas.height = this.mmH;
    canvas.style.cssText = `display:block;width:${this.mmW}px;height:${this.mmH}px;`;

    // ── Controls strip ────────────────────────────────────────────────────────
    const ctrlStrip = document.createElement('div');
    ctrlStrip.style.cssText = [
      'position:absolute', 'top:0', 'left:0', 'right:0', 'height:28px',
      'display:flex', 'align-items:center', 'justify-content:flex-end', 'gap:2px',
      'background:rgba(0,0,0,0.55)', 'padding:0 4px',
      'transition:opacity 0.4s', 'opacity:1', 'pointer-events:auto',
    ].join(';');

    // Auto-hide: show on creation and on any minimap touch; hide after 3s.
    let stripTimer: ReturnType<typeof setTimeout> | null = null;
    const showStrip = () => {
      ctrlStrip.style.opacity       = '1';
      ctrlStrip.style.pointerEvents = 'auto';
      if (stripTimer) clearTimeout(stripTimer);
      stripTimer = setTimeout(() => {
        ctrlStrip.style.opacity       = '0';
        ctrlStrip.style.pointerEvents = 'none';
        stripTimer = null;
      }, 3000);
    };
    showStrip();
    container.addEventListener('pointerdown', showStrip);

    const mkCtrlBtn = (label: string, title: string) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.style.cssText = [
        'width:26px', 'height:26px', 'padding:0', 'background:transparent', 'border:none',
        'color:rgba(200,200,255,0.9)', 'font-size:15px', 'line-height:1',
        'cursor:pointer', 'display:flex', 'align-items:center', 'justify-content:center',
      ].join(';');
      return b;
    };
    const settingsBtn = mkCtrlBtn('⚙', 'Minimap position');
    const minimizeBtn = mkCtrlBtn('▭', 'Minimize minimap');

    ctrlStrip.appendChild(settingsBtn);
    ctrlStrip.appendChild(minimizeBtn);
    container.appendChild(canvas);
    container.appendChild(ctrlStrip);

    // ── Restore button (in top bar, shown only when minimized) ────────────────
    const restoreBtn = document.createElement('button');
    restoreBtn.title = 'Show minimap';
    restoreBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1" y="1" width="14" height="14" rx="2" stroke="rgba(160,160,255,0.8)" stroke-width="1.5"/>
      <rect x="3" y="3" width="4" height="3" rx="0.5" fill="rgba(60,200,100,0.9)"/>
      <circle cx="11" cy="10" r="2.5" fill="rgba(255,80,255,0.9)"/>
    </svg>`;
    restoreBtn.style.cssText = [
      'width:34px', 'height:30px', 'padding:0', 'margin:0 2px',
      'background:rgba(20,20,50,0.7)', 'border:1px solid rgba(80,80,140,0.5)',
      'border-radius:4px', 'cursor:pointer', 'pointer-events:auto',
      'display:none', 'align-items:center', 'justify-content:center', 'flex-shrink:0',
    ].join(';');
    restoreBtn.addEventListener('click', () => {
      this.mmSnap = this.mmLastVisible as MmSnap;
      localStorage.setItem('dv-mm-snap', this.mmSnap);
      this.applyMmSnap(container, restoreBtn);
      showStrip();
    });
    this.topBarEl?.appendChild(restoreBtn);
    this.mmRestoreBtn = restoreBtn;

    // ── Settings popover ──────────────────────────────────────────────────────
    let settingsDlg: HTMLElement | null = null;
    const closeSettingsDlg = () => { settingsDlg?.remove(); settingsDlg = null; };

    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (settingsDlg) { closeSettingsDlg(); return; }
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;z-index:1002;display:flex;flex-direction:column;align-items:center;';

      const rect = container.getBoundingClientRect();
      const snapOnLeft = this.mmSnap.endsWith('-left');
      const onBottom   = this.mmSnap.startsWith('bottom');
      if (snapOnLeft) wrap.style.left  = `${rect.left}px`;
      else            wrap.style.right = `${window.innerWidth - rect.right}px`;
      if (onBottom)   wrap.style.bottom = `${window.innerHeight - rect.top + 6}px`;
      else            wrap.style.top    = `${rect.bottom + 6}px`;

      // 2×2 corner-picker grid — a triangle in each tile points toward the
      // panel corner it represents; the active corner is highlighted.
      const panel = document.createElement('div');
      panel.style.cssText = [
        'display:grid', 'grid-template-columns:repeat(2,34px)', 'grid-template-rows:repeat(2,34px)', 'gap:4px',
        'background:#12122a', 'border:1.5px solid #444488', 'border-radius:12px',
        'padding:6px', 'box-shadow:0 6px 20px rgba(0,0,0,0.6)',
      ].join(';');

      // wedge path per corner: a right triangle filling that corner of a 32×32 tile.
      const wedgePath: Record<MmSnap & string, string> = {
        'top-left':     'M4,4 L18,4 L4,18 Z',
        'top-right':    'M28,4 L28,18 L14,4 Z',
        'bottom-left':  'M4,28 L4,14 L18,28 Z',
        'bottom-right': 'M28,28 L14,28 L28,14 Z',
        'minimized':    '',
      };
      const corners: Exclude<MmSnap, 'minimized'>[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
      for (const corner of corners) {
        const active = this.mmSnap === corner;
        const tile = document.createElement('button');
        tile.title = corner.replace('-', ' ');
        tile.style.cssText = [
          'width:34px', 'height:34px', 'padding:0', 'cursor:pointer', 'border-radius:6px',
          active ? 'background:#2244aa;border:1.5px solid #88aaff;' : 'background:#1a1a3a;border:1px solid #33335a;',
        ].join(';');
        tile.innerHTML = `<svg width="32" height="32" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">
          <path d="${wedgePath[corner]}" fill="${active ? '#eef4ff' : '#7788bb'}"/>
        </svg>`;
        tile.addEventListener('click', () => {
          this.mmSnap = corner;
          localStorage.setItem('dv-mm-snap', this.mmSnap);
          this.applyMmSnap(container, restoreBtn);
          showStrip();
          closeSettingsDlg();
        });
        panel.appendChild(tile);
      }

      // Small tail pointing back toward the ⚙ button that opened this popover.
      const tail = document.createElement('div');
      const tailSize = 7;
      tail.style.cssText = onBottom
        ? `width:0;height:0;border-left:${tailSize}px solid transparent;border-right:${tailSize}px solid transparent;border-top:${tailSize}px solid #444488;margin-top:-1px;`
        : `width:0;height:0;border-left:${tailSize}px solid transparent;border-right:${tailSize}px solid transparent;border-bottom:${tailSize}px solid #444488;margin-bottom:-1px;`;
      tail.style.alignSelf = snapOnLeft ? 'flex-start' : 'flex-end';
      if (onBottom) { wrap.appendChild(tail); wrap.appendChild(panel); }
      else          { wrap.appendChild(panel); wrap.appendChild(tail); }

      wrap.addEventListener('pointerdown', (e) => e.stopPropagation());
      settingsDlg = wrap;
      document.body.appendChild(wrap);
      setTimeout(() => document.addEventListener('pointerdown', closeSettingsDlg, { once: true }), 0);
    });

    minimizeBtn.addEventListener('click', () => {
      this.mmSnap = 'minimized';
      localStorage.setItem('dv-mm-snap', this.mmSnap);
      this.applyMmSnap(container, restoreBtn);
    });

    // ── Drag-to-snap on canvas ────────────────────────────────────────────────
    // (strip buttons stop propagation so they never start a drag)
    ctrlStrip.addEventListener('pointerdown', (e) => e.stopPropagation());
    let dragging = false, dragOffX = 0, dragOffY = 0, hasMoved = false;
    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      dragging = true; hasMoved = false;
      const r  = container.getBoundingClientRect();
      dragOffX = e.clientX - r.left;
      dragOffY = e.clientY - r.top;
      container.style.cursor     = 'grabbing';
      container.style.transition = 'none'; // instant, lag-free follow while dragging
      container.style.boxShadow  = '0 10px 26px rgba(0,0,0,0.65)';
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      e.preventDefault();
      const newLeft = e.clientX - dragOffX;
      const newTop  = e.clientY - dragOffY;
      const r = container.getBoundingClientRect();
      if (Math.abs(newLeft - r.left) > 5 || Math.abs(newTop - r.top) > 5) hasMoved = true;
      container.style.left   = `${newLeft}px`;
      container.style.right  = 'auto';
      container.style.top    = `${newTop}px`;
      container.style.bottom = 'auto';
    });
    canvas.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      container.style.cursor    = '';
      container.style.boxShadow = '';
      if (!hasMoved) return;
      const r    = container.getBoundingClientRect();
      const midX = window.innerWidth  / 2;
      const midY = window.innerHeight / 2;
      const vert  = (r.top  + this.mmH / 2) < midY ? 'top'   : 'bottom';
      const horiz = (r.left + this.mmW / 2) < midX ? 'left'  : 'right';
      this.mmSnap = `${vert}-${horiz}` as MmSnap;
      localStorage.setItem('dv-mm-snap', this.mmSnap);
      this.applyMmSnap(container, restoreBtn);
      showStrip();
    });

    this.applyMmSnap(container, restoreBtn);
    document.body.appendChild(container);
    this.mmContainer = container;

    const ctx = canvas.getContext('2d')!;

    // Dark background.
    ctx.fillStyle = '#0d0d20';
    ctx.fillRect(0, 0, this.mmW, this.mmH);

    // Draw barrier walls geometrically.
    drawBarriersOnCanvas(
      ctx, this.trackPieces,
      this.mmWL, this.mmWT,
      this.mmW / this.mmWW, this.mmH / this.mmWH,
      0, 0, '#33bb55', 1.5,
    );

    // Capture the static track as a reusable ImageData baseline.
    this.minimapTrackImg = ctx.getImageData(0, 0, this.mmW, this.mmH);
    this.minimapCanvas   = canvas;
    this.minimapCtx      = ctx;

    // Drive the car-dot repaint with requestAnimationFrame instead of Phaser's
    // scene update(), which may not fire reliably in all Phaser 4 configurations.
    let rafId = 0;
    const tick = () => {
      if (this.minimapCtx && this.minimapTrackImg && this.carImg && this.mmW > 0) {
        const ctx = this.minimapCtx;
        ctx.putImageData(this.minimapTrackImg, 0, 0);

        // Checkpoint dots
        for (let i = 0; i < this.checkpointIndices.length; i++) {
          const mi = this.checkpointIndices[i];
          const m  = this.trackMarkers[mi];
          const mx = (m.x - this.mmWL) / this.mmWW * this.mmW;
          const my = (m.y - this.mmWT) / this.mmWH * this.mmH;
          const touched = this.checkpointTouched[i];
          ctx.beginPath();
          ctx.arc(mx, my, 4, 0, Math.PI * 2);
          ctx.fillStyle = touched ? '#ffee00' : '#554400';
          ctx.fill();
          if (touched) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth   = 1;
            ctx.stroke();
          }
        }

        // Finish line square
        if (this.finishIndex >= 0) {
          const fm = this.trackMarkers[this.finishIndex];
          const fx = (fm.x - this.mmWL) / this.mmWW * this.mmW;
          const fy = (fm.y - this.mmWT) / this.mmWH * this.mmH;
          ctx.fillStyle = this.finishActive ? '#ffffff' : '#444444';
          ctx.fillRect(fx - 3, fy - 3, 6, 6);
          if (this.finishActive) {
            ctx.strokeStyle = '#ffee00';
            ctx.lineWidth   = 1;
            ctx.strokeRect(fx - 3, fy - 3, 6, 6);
          }
        }

        // Ghost cars (drawn first so the player car renders on top)
        for (const state of this.ghostStates) {
          if (!state.carImg.visible) continue;
          const gx   = (state.carImg.x - this.mmWL) / this.mmWW * this.mmW;
          const gy   = (state.carImg.y - this.mmWT) / this.mmWH * this.mmH;
          const css  = '#' + state.trailTint.toString(16).padStart(6, '0');
          const rad  = state.carImg.angle * (Math.PI / 180);
          drawMiniCar(ctx, gx, gy, Math.sin(rad), -Math.cos(rad), css, 1, 10);
        }

        // Player car (magenta, slightly larger so it reads on top)
        const dotX = (this.carImg.x - this.mmWL) / this.mmWW * this.mmW;
        const dotY = (this.carImg.y - this.mmWT) / this.mmWH * this.mmH;
        const playerRad = this.carImg.angle * (Math.PI / 180);
        drawMiniCar(ctx, dotX, dotY, Math.sin(playerRad), -Math.cos(playerRad), '#ff33ff', 1, 15);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    // Clean up DOM elements on scene shutdown.
    this.events.once('shutdown', () => {
      cancelAnimationFrame(this.pickRafId);
      cancelAnimationFrame(rafId);
      closeSettingsDlg();
      container.remove();
      this.mmContainer     = null;
      this.mmRestoreBtn    = null;
      this.minimapCtx      = null;
      this.minimapTrackImg = null;
      this.minimapCanvas   = null;
    });
  }

  // ── Turn handling ─────────────────────────────────────────────────────────────

  private handlePick(ptr: Phaser.Input.Pointer) {
    const wp   = this.cameras.main.getWorldPoint(ptr.x, ptr.y);
    const natX = this.gx + this.velX;
    const natY = this.gy + this.velY;
    const hitR = Math.floor(gridPx / 2) + 4;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = natX + dx, ty = natY + dy;
        const twx = tx * gridPx, twy = ty * gridPx;
        if ((wp.x - twx) ** 2 + (wp.y - twy) ** 2 <= hitR * hitR) {
          const fromWX = this.gx * gridPx, fromWY = this.gy * gridPx;
          if (!intersectsBarrier(fromWX, fromWY, twx, twy, this.trackPieces) ||
              this.finishBeforeBarrier(fromWX, fromWY, twx, twy)) {
            // Safe move — or finish line crossed before barrier (counts as a win, no crash).
            this.commitMove(tx, ty, dx, dy);
          } else {
            // Player deliberately picked a barrier-crossing target.
            // If we're in a forced-crash pause the turn was already counted; otherwise count it now.
            this.commitCrash(tx, ty, !this.pendingForcedCrash);
          }
          return;
        }
      }
    }
  }

  private commitMove(newGX: number, newGY: number, dvx: number, dvy: number) {
    this.stopPickAnim();
    this.picking = false;
    this.velGfx.clear();
    this.pickGfx.clear();

    this.moveFromWX = this.gx * gridPx;
    this.moveFromWY = this.gy * gridPx;
    this.moveToWX   = newGX  * gridPx;
    this.moveToWY   = newGY  * gridPx;

    this.ghostMoves.push({ gx: newGX, gy: newGY, crash: false });
    this.drawTrailSegment(this.gx, this.gy, newGX, newGY, false);

    // Commit ripple — pulse from the destination dot.
    this.spawnCommitRipple(newGX * gridPx, newGY * gridPx);

    const newVX      = this.velX + dvx;
    const newVY      = this.velY + dvy;
    const spd        = Math.hypot(newVX, newVY);
    playPickMove(spd);
    const headingDeg = Math.atan2(newVX, -newVY) * (180 / Math.PI);

    // Anticipation lean: dip a few degrees opposite the turn before snapping
    // to the new heading, instead of an instant rotation.
    const prevAngle  = this.carImg.angle;
    const normDelta  = ((headingDeg - prevAngle + 180) % 360 + 360) % 360 - 180;
    if (Math.abs(normDelta) > 1) {
      const leanAngle = prevAngle - Math.sign(normDelta) * 9;
      this.tweens.add({
        targets: this.carImg, angle: leanAngle, duration: 45, ease: 'Sine.easeOut',
        onComplete: () => {
          this.tweens.add({
            targets:    this.carImg, angle: prevAngle + normDelta, duration: 135, ease: 'Quad.easeOut',
            onComplete: () => this.carImg.setAngle(headingDeg),
          });
        },
      });
    } else {
      this.carImg.setAngle(headingDeg);
    }

    // Speed lines — drawn into velGfx (cleared at tween start, reset in onComplete).
    const showLines = spd >= 2.5;
    const snx = newVX / (spd || 1), sny = newVY / (spd || 1); // unit velocity
    const spx = -sny, spy = snx;                               // perpendicular

    this.tweens.add({
      targets:  this.carImg,
      x:        newGX * gridPx,
      y:        newGY * gridPx,
      duration: 180,
      ease:     'Quad.easeInOut',
      onUpdate: () => {
        this.checkMarkerCrossing();
        if (!showLines) return;
        const cx = this.carImg.x, cy = this.carImg.y;
        this.velGfx.clear();
        for (let i = 0; i < 5; i++) {
          const t      = i / 4;
          const spread = (i - 2) * gridPx * 0.28;
          const back   = gridPx * (0.5 + t * 1.1) * (spd / 3);
          const len    = gridPx * (0.3 + t * 0.45) * (spd / 3);
          const a      = 0.5 * (1 - t * 0.55);
          const lx     = cx - snx * back + spx * spread;
          const ly     = cy - sny * back + spy * spread;
          this.velGfx.lineStyle(1.2, 0xffffff, a);
          this.velGfx.beginPath();
          this.velGfx.moveTo(lx, ly);
          this.velGfx.lineTo(lx - snx * len, ly - sny * len);
          this.velGfx.strokePath();
        }
      },
      onComplete: () => {
        if (showLines) this.velGfx.clear();
        this.gx   = newGX;
        this.gy   = newGY;
        this.velX = newVX;
        this.velY = newVY;
        this.turn++;
        this.updateHud();

        // Landing squash-and-stretch wobble.
        this.carImg.setScale(1.22, 0.78);
        this.tweens.add({
          targets: this.carImg, scaleX: 1, scaleY: 1,
          duration: 220, ease: 'Back.easeOut',
        });

        this.advanceGhosts();

        this.checkMarkerCrossing();
        if (this.won) return;

        if (this.anyValidMove()) {
          this.framePicker();
        } else {
          this.handleCrash();
        }
      },
    });
  }

  // ── Crash handling ───────────────────────────────────────────────────────────

  private anyValidMove(): boolean {
    const fromWX = this.gx * gridPx, fromWY = this.gy * gridPx;
    const natX   = this.gx + this.velX;
    const natY   = this.gy + this.velY;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!intersectsBarrier(fromWX, fromWY, (natX + dx) * gridPx, (natY + dy) * gridPx, this.trackPieces)) {
          return true;
        }
      }
    }
    return false;
  }

  private handleCrash() {
    // All 9 targets are off-track. Show them as dark-red X and wait for the player
    // to deliberately choose one — they may prefer one crash point over another.
    this.pendingForcedCrash = true;
    this.picking            = true;
    this.drawUI();
    this.panTo((this.gx + this.velX) * gridPx, (this.gy + this.velY) * gridPx, 450);
  }

  // Animate car to barrier contact, explode toward the selected target in slow-mo,
  // then recover to the nearest safe grid point at full speed.
  // countTurn: true when the player chose this as their move; false when the turn was
  // already counted by a preceding commitMove (forced crash).
  private commitCrash(crashGX: number, crashGY: number, countTurn: boolean) {
    if (this.crashing) return;
    logEvent('race_crashed');
    this.stopPickAnim();
    this.crashing           = true;
    this.pendingForcedCrash = false;
    this.picking            = false;
    this.velGfx.clear();
    this.pickGfx.clear();

    // crashes++ is deferred to Phase 2 so the penalty only applies when the car
    // physically reaches the barrier (not when the player picks the cell).
    if (countTurn) this.turn++;
    this.updateHud();

    // Set move bounds so triggerWin() can compute the correct finesse fraction
    // if the finish line is crossed during Phase 1's animation.
    this.moveFromWX = this.gx * gridPx;
    this.moveFromWY = this.gy * gridPx;
    this.moveToWX   = crashGX * gridPx;
    this.moveToWY   = crashGY * gridPx;

    this.ghostMoves.push({ gx: crashGX, gy: crashGY, crash: true });
    this.drawTrailSegment(this.gx, this.gy, crashGX, crashGY, true);

    const crashWX = crashGX * gridPx;
    const crashWY = crashGY * gridPx;
    const safeGX  = this.gx;
    const safeGY  = this.gy;
    const safeWX  = safeGX * gridPx;
    const safeWY  = safeGY * gridPx;

    // Find the last on-surface pixel along the car's path — the barrier contact point.
    const contact   = this.findBarrierContact(this.gx * gridPx, this.gy * gridPx, crashWX, crashWY);
    const contactWX = contact.wx;
    const contactWY = contact.wy;

    // Point car toward the crash cell.
    const hdx = crashGX - this.gx, hdy = crashGY - this.gy;
    if (hdx !== 0 || hdy !== 0) {
      this.carImg.setAngle(Math.atan2(hdx, -hdy) * (180 / Math.PI));
    }

    // Pan only when necessary: if both the car and the barrier contact point
    // (where the crash actually happens — the popup, particles, and fragments
    // all originate there) are already on screen, leave the view alone.
    // Otherwise centre on their midpoint. Using the contact point rather than
    // the selected crash cell matters for high-speed crashes, where the crash
    // cell can be many grid units past the wall — panning toward it would push
    // the actual impact point toward the edge of the screen or off it entirely.
    const wv = this.cameras.main.worldView;
    if (!wv.contains(this.carImg.x, this.carImg.y) || !wv.contains(contactWX, contactWY)) {
      this.panTo(
        (this.carImg.x + contactWX) / 2,
        (this.carImg.y + contactWY) / 2,
        200,
      );
    }

    // ── Phase 1: full-speed drive to barrier contact ───────────────────────────
    this.tweens.add({
      targets:  this.carImg,
      x: contactWX, y: contactWY,
      duration: 280,
      ease:     'Quad.easeIn',
      onUpdate:   () => this.checkMarkerCrossing(), // safety net: detect finish before contact
      onComplete: () => {
        // If the finish line was crossed during Phase 1, treat as a win — no crash penalty.
        if (this.won) {
          const last = this.ghostMoves[this.ghostMoves.length - 1];
          if (last) last.crash = false;
          this.crashing = false;
          this.advanceGhosts();
          return;
        }

        // ── Phase 2: slow-motion explosion from contact → selected target ──────
        // Count the crash NOW — car has physically reached the barrier.
        this.crashes++;
        this.updateHud();

        this.cameras.main.shake(180, 0.009);

        // Car flash: two red pulses before fragments take over.
        this.carImg.setTint(0xff2200);
        this.time.delayedCall( 60, () => { this.carImg.clearTint(); });
        this.time.delayedCall(120, () => { this.carImg.setTint(0xff4400); });
        this.time.delayedCall(180, () => { this.carImg.clearTint(); });

        this.showCrashPopup(contactWX, contactWY);

        playCrash();

        // Particle emitter starts at contact, slides into the barrier toward the crash cell.
        const emitter = this.spawnCrashParticles(contactWX, contactWY);
        if (emitter) {
          this.tweens.add({
            targets:    emitter,
            x:          crashWX,
            y:          crashWY,
            duration:   440,
            ease:       'Quad.easeInOut',
            onComplete: () => emitter.stop(),
          });
        }

        // Fragments arc from contact point toward the selected crash cell.
        this.spawnCarFragments(contactWX, contactWY, crashWX, crashWY);

        // ── Phase 3: car regenerates at wreck endpoint, drives to safe point ───
        this.time.delayedCall(520, () => {
          emitter?.destroy();

          // Briefly materialise at the wreck endpoint (the selected crash cell).
          this.carImg.setPosition(crashWX, crashWY);
          this.carImg.setAlpha(0.8);
          this.carImg.setVisible(true);

          // Full-speed drive from wreck endpoint to safe point.
          this.tweens.add({
            targets:  this.carImg,
            x: safeWX, y: safeWY,
            duration: 280,
            ease:     'Quad.easeInOut',
            onComplete: () => {
              this.gx   = safeGX;
              this.gy   = safeGY;
              this.velX = 0;
              this.velY = 0;
              this.carImg.setAlpha(1);
              this.crashing = false;
              this.advanceGhosts();
              this.checkMarkerCrossing();
              if (!this.won) this.framePicker();
            },
          });
        });
      },
    });
  }

  // Walk from fromW toward toW in 20 steps; return the last pixel that is on-surface.
  // This gives the approximate point where the car's path crosses the barrier edge.
  // Returns true when the finish line is crossed before the barrier on the given path.
  // Used in handlePick to redirect a crash-bound move to commitMove so the win registers cleanly.
  private finishBeforeBarrier(fromWX: number, fromWY: number, toWX: number, toWY: number): boolean {
    if (this.finishIndex < 0) return false;
    if (this.checkpointIndices.length > 0 && !this.checkpointTouched.every(Boolean)) return false;
    const tFinish = this.findFinishContactFraction(fromWX, fromWY, toWX, toWY);
    if (tFinish >= 1) return false; // finish not on this path
    for (let i = 1; i <= 40; i++) {
      const t  = i / 40;
      const wx = fromWX + (toWX - fromWX) * t;
      const wy = fromWY + (toWY - fromWY) * t;
      if (pointInsideBarrier(wx, wy, this.trackPieces)) return tFinish < t;
    }
    return false;
  }

  private findBarrierContact(
    fromWX: number, fromWY: number,
    toWX:   number, toWY:   number,
  ): { wx: number; wy: number } {
    let lastWX = fromWX, lastWY = fromWY;
    for (let i = 1; i <= 40; i++) {
      const t  = i / 40;
      const wx = fromWX + (toWX - fromWX) * t;
      const wy = fromWY + (toWY - fromWY) * t;
      if (pointInsideBarrier(wx, wy, this.trackPieces)) break;
      lastWX = wx;
      lastWY = wy;
    }
    return { wx: lastWX, wy: lastWY };
  }

  /**
   * Walk the finishing move in 200 steps and return the parameter t ∈ [0,1]
   * at which the path first crosses the finish gate.
   * t=0 means the car was already on the line; t=1 means contact at the target.
   */
  private findFinishContactFraction(
    fromWX: number, fromWY: number,
    toWX:   number, toWY:   number,
  ): number {
    if (this.finishIndex < 0) return 1;
    const fm    = this.trackMarkers[this.finishIndex];
    const steps = 200;
    for (let i = 0; i <= steps; i++) {
      const t  = i / steps;
      const wx = fromWX + (toWX - fromWX) * t;
      const wy = fromWY + (toWY - fromWY) * t;
      if (this.crossesMarker(fm, wx, wy)) return t;
    }
    return 1;
  }

  private spawnCrashParticles(
    wx: number, wy: number,
  ): Phaser.GameObjects.Particles.ParticleEmitter | null {
    try {
      const emitter = this.add.particles(wx, wy, 'spark', {
        speed:     { min: 20, max: 80 },
        angle:     { min: 0, max: 360 },
        scale:     { start: 2.0, end: 0 },
        alpha:     { start: 1,   end: 0 },
        tint:      [0xffffff, 0xff6600, 0xffaa00, 0xffff44, 0xff2200],
        lifespan:  700,
        gravityY:  30,
        frequency: 20,
        quantity:  3,
      });
      // Initial impact burst while the emitter is still at the contact point.
      emitter.emitParticle(30);
      return emitter;
    } catch (e) {
      console.warn('[crash particles]', e);
      return null;
    }
  }

  private spawnCarFragments(wx: number, wy: number, targetWX: number, targetWY: number): void {
    const heading = this.carImg.angle;
    const headRad = heading * (Math.PI / 180);
    const cos = Math.cos(headRad), sin = Math.sin(headRad);

    const HW = Math.round(gridPx * 0.50);
    const HH = Math.round(gridPx * 0.85);

    const rot = (lx: number, ly: number): [number, number] =>
      [lx * cos - ly * sin, lx * sin + ly * cos];

    // Two triangles split along the car's centreline.
    const halves: Array<{ verts: [number, number][]; sideways: [number, number] }> = [
      { verts: [[0, -HH], [-HW, HH], [0, HH * 0.35]], sideways: [-1, 0] },
      { verts: [[0, -HH], [0, HH * 0.35], [HW, HH]],  sideways: [1,  0] },
    ];

    this.carImg.setVisible(false);

    for (const half of halves) {
      const lCX = half.verts.reduce((s, v) => s + v[0], 0) / half.verts.length;
      const lCY = half.verts.reduce((s, v) => s + v[1], 0) / half.verts.length;
      const [wCX, wCY] = rot(lCX, lCY);

      const gfx = this.add.graphics()
        .setPosition(wx + wCX, wy + wCY)
        .setAngle(heading)
        .setDepth(12);

      gfx.fillStyle(0xff44cc, 1.0);
      gfx.fillPoints(
        // fillPoints only reads .x/.y at runtime; its TS signature demands a
        // real Phaser.Math.Vector2[] though, so plain {x,y} literals need this cast.
        half.verts.map(([x, y]) => ({ x: x - lCX, y: y - lCY })) as unknown as Phaser.Math.Vector2[],
        true,
      );

      // Each fragment travels toward the safe point with a small sideways scatter.
      const [swX, swY] = rot(...half.sideways);
      const scatter    = gridPx * 0.6;
      const spin       = (Math.random() > 0.5 ? 1 : -1) * (180 + Math.random() * 200);

      this.tweens.add({
        targets:    gfx,
        x:          targetWX + swX * scatter,
        y:          targetWY + swY * scatter,
        angle:      heading + spin,
        alpha:      0,
        duration:   460 + Math.random() * 120,
        ease:       'Quad.easeInOut',
        onComplete: () => gfx.destroy(),
      });
    }
  }

  // ── Track markers (checkpoints + finish line) ─────────────────────────────────

  private addTrackMarkers(): void {
    this.markerImgList     = [];
    this.checkpointIndices = [];
    this.checkpointTouched = [];
    this.finishIndex       = -1;
    this.finishActive      = false;
    this.won               = false;
    this.finishIsStartPos  = false;
    this.finishEarlyWarned = false;

    for (let i = 0; i < this.trackMarkers.length; i++) {
      const m   = this.trackMarkers[i];
      const key = m.kind === 'finish'        ? 'tile_finish_0'
                : m.shape === 'circle'       ? 'tile_checkpoint_circle_0'
                :                              'tile_checkpoint_0';
      const img = this.add.image(m.x, m.y, key)
        .setAngle(m.rotation)
        .setOrigin(0.5)
        .setDepth(3);

      if (m.kind === 'checkpoint') {
        this.checkpointIndices.push(i);
        this.checkpointTouched.push(false);
      } else {
        this.finishIndex      = i;
        this.finishIsStartPos = Math.hypot(m.x - this.startWX, m.y - this.startWY) < 1;
      }
      this.markerImgList.push(img);
    }
  }

  private checkMarkerCrossing(carWX = this.carImg.x, carWY = this.carImg.y): void {
    if (this.won) return;

    let anyNewlyTouched = false;
    for (let i = 0; i < this.checkpointIndices.length; i++) {
      if (this.checkpointTouched[i]) continue;
      const mi = this.checkpointIndices[i];
      const m  = this.trackMarkers[mi];
      if (this.crossesMarker(m, carWX, carWY)) {
        this.checkpointTouched[i] = true;
        const img = this.markerImgList[mi];
        img.setTexture(m.shape === 'circle' ? 'tile_checkpoint_circle_1' : 'tile_checkpoint_1');
        img.setScale(1); // stop the proximity pulse at a clean baseline before the pop
        this.tweens.add({
          targets: img, scaleX: 1.5, scaleY: 1.5,
          duration: 160, ease: 'Back.easeOut', yoyo: true,
        });
        this.spawnCheckpointRing(m.x, m.y, this.carImg.angle);
        playCheckpoint();
        anyNewlyTouched = true;
      }
    }

    const allCheckpointsDone =
      this.checkpointIndices.length === 0 ||
      this.checkpointTouched.every(Boolean);

    if (anyNewlyTouched && allCheckpointsDone && !this.finishActive && this.finishIndex >= 0) {
      this.finishActive = true;
      this.markerImgList[this.finishIndex].setTexture('tile_finish_1');
    }

    if (allCheckpointsDone && this.finishIndex >= 0) {
      const fm = this.trackMarkers[this.finishIndex];
      if (this.crossesMarker(fm, carWX, carWY)) {
        this.triggerWin();
      }
    } else if (this.finishIndex >= 0 && !this.finishIsStartPos) {
      const fm       = this.trackMarkers[this.finishIndex];
      const touching = this.crossesMarker(fm, carWX, carWY);
      if (touching && !this.finishEarlyWarned) {
        this.finishEarlyWarned = true;
        this.showToast('You still have checkpoints left!');
      } else if (!touching) {
        this.finishEarlyWarned = false;
      }
    }
  }

  private crossesMarker(
    m: { x: number; y: number; rotation: number; shape: 'gate' | 'circle' },
    carWX: number, carWY: number,
  ): boolean {
    const dx = carWX - m.x;
    const dy = carWY - m.y;

    if (m.shape === 'circle') {
      // Simple radius test — circle waypoints aren't orientation-dependent.
      return Math.hypot(dx, dy) <= gridPx + 10;
    }

    // Gate: project into marker's local space.
    //   localX = along the stripe (must be within half the corridor width)
    //   localY = crossing the line (must be within one grid step)
    const angle  = m.rotation * Math.PI / 180;
    const localX =  dx * Math.cos(angle) + dy * Math.sin(angle);
    const localY = -dx * Math.sin(angle) + dy * Math.cos(angle);
    return Math.abs(localX) <= CORRIDOR / 2 && Math.abs(localY) <= gridPx;
  }

  private showToast(msg: string): void {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = [
      'position:fixed', 'bottom:32px', 'left:50%',
      'transform:translateX(-50%) translateY(12px)', 'opacity:0',
      'transition:opacity 0.2s ease, transform 0.2s ease',
      'background:#22224a', 'color:#aaccff', 'border:1px solid #6666cc',
      'border-radius:6px', 'padding:8px 18px', 'font:13px Arial,sans-serif',
      'z-index:9500', 'pointer-events:none', 'white-space:nowrap',
    ].join(';');
    document.body.appendChild(el);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.opacity   = '1';
      el.style.transform = 'translateX(-50%) translateY(0)';
    }));
    setTimeout(() => {
      el.style.opacity   = '0';
      el.style.transform = 'translateX(-50%) translateY(-8px)';
    }, 2020);
    setTimeout(() => el.remove(), 2300);
  }

  private triggerWin(): void {
    if (this.won) return;
    logEvent('race_finished');
    this.won     = true;
    this.picking = false;
    this.velGfx.clear();
    this.pickGfx.clear();

    // Flash + brief zoom-out.
    this.spawnFinishFlash();
    this.spawnFinishBurst(this.carImg.x, this.carImg.y, this.carImg.angle);
    playFinish();
    const cam     = this.cameras.main;
    const curZoom = cam.zoom;
    this.tweens.add({
      targets: cam, zoom: curZoom * 0.7,
      duration: 550, ease: 'Quad.easeOut',
      onComplete: () => {
        this.tweens.add({
          targets: cam, zoom: curZoom,
          duration: 450, ease: 'Quad.easeIn',
        });
      },
    });

    const finesse = this.findFinishContactFraction(
      this.moveFromWX, this.moveFromWY,
      this.moveToWX,   this.moveToWY,
    );
    const score    = this.turn + this.crashes + Math.min(finesse, 0.99);
    const scoreStr = score.toFixed(2);
    this.updateHud(); // pop the turn/crash counters one last time
    if (this.scoreValEl) this.scoreValEl.textContent = scoreStr;

    this.currentGhost = {
      v:          1,
      trackId:    this.trackEntry.id,
      score,
      startGX:    Math.round(this.startWX / gridPx),
      startGY:    Math.round(this.startWY / gridPx),
      moves:      [...this.ghostMoves],
      author:     username || undefined,
      recordedAt: Date.now(),
    };

    // Wait for the finish flash/zoom to play out before showing the dialog,
    // so the player actually sees the finish animation instead of it being
    // instantly covered up.
    this.time.delayedCall(WIN_DIALOG_DELAY_MS, () => this.showWinDialog(score, scoreStr));
  }

  private showWinDialog(score: number, scoreStr: string): void {
    // ── Overlay shell ─────────────────────────────────────────────────────────
    const overlay = document.createElement('div');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:1002',
      'display:flex', 'align-items:center', 'justify-content:center',
      'background:rgba(0,0,0,0.6)', 'overflow-y:auto', 'overflow-x:hidden', 'padding:16px',
      'box-sizing:border-box', 'opacity:0', 'transition:opacity 0.3s ease-out',
    ].join(';');

    const card = document.createElement('div');
    card.style.cssText = [
      'background:#0d0d1e', 'border:1.5px solid #444488', 'border-radius:10px',
      'padding:18px 16px 14px', 'width:min(340px,100%)',
      'display:flex', 'flex-direction:column', 'gap:10px',
      'box-shadow:0 8px 32px rgba(0,0,0,0.7)',
      'transform:translateY(24px) scale(0.94)', 'transition:transform 0.4s cubic-bezier(0.2,0.9,0.3,1.3)',
    ].join(';');

    // Score header
    const scoreHeader = document.createElement('div');
    scoreHeader.style.cssText = 'text-align:center;';
    const finishTitle = document.createElement('div');
    finishTitle.style.cssText = "font:bold clamp(26px,7vw,44px) 'Arial Black',Arial,sans-serif;color:#ffee00;text-shadow:0 0 16px #ff8800,0 2px 4px #000;line-height:1.1;";
    finishTitle.textContent = 'FINISH!';
    const trackLabel = document.createElement('div');
    trackLabel.style.cssText = 'font:13px Arial,sans-serif;color:#8888bb;margin-top:2px;letter-spacing:0.04em;';
    trackLabel.textContent = this.trackEntry.name;
    const scoreLabel = document.createElement('div');
    scoreLabel.style.cssText = 'font:bold clamp(14px,4vw,20px) Arial,sans-serif;color:#ccddff;margin-top:4px;';
    scoreLabel.textContent = `Score: ${scoreStr}`;
    scoreHeader.appendChild(finishTitle);
    scoreHeader.appendChild(trackLabel);
    scoreHeader.appendChild(scoreLabel);
    if (this.crashes > 0) {
      const crashLabel = document.createElement('div');
      crashLabel.style.cssText = 'font:13px Arial,sans-serif;color:#ffaa44;margin-top:2px;';
      crashLabel.textContent = `${this.crashes} crash${this.crashes > 1 ? 'es' : ''}`;
      scoreHeader.appendChild(crashLabel);
    }
    card.appendChild(scoreHeader);

    // Upload status row (logged-in only)
    let statusEl: HTMLElement | null = null;
    if (isLoggedIn) {
      statusEl = document.createElement('div');
      statusEl.style.cssText = 'font:13px Arial,sans-serif;color:#8899cc;text-align:center;min-height:1.4em;';
      statusEl.textContent = 'Uploading…';
      card.appendChild(statusEl);
    }

    // Swappable content area (race results ↔ all-time leaderboard)
    const contentEl = document.createElement('div');
    card.appendChild(contentEl);

    // Persistent action buttons
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;justify-content:center;margin-top:4px;flex-wrap:wrap;';

    const makeBtn = (label: string, fg: string, bg: string, border: string) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = `padding:10px 20px;font:bold 14px Arial,sans-serif;color:${fg};background:${bg};border:1px solid ${border};border-radius:6px;cursor:pointer;`;
      return b;
    };

    const playAgainBtn = makeBtn('Play Again', '#ccffcc', '#0a2a0a', '#33aa33');
    playAgainBtn.addEventListener('click', () => {
      overlay.remove(); this.finishOverlayEl = null;
      this.scene.start('Game', { track: this.trackEntry });
    });
    const exitBtn = makeBtn('Exit', '#aaaacc', '#1a1a2a', '#444466');
    exitBtn.addEventListener('click', () => {
      overlay.remove(); this.finishOverlayEl = null;
      this.exitToMenu();
    });
    const viewBtn = makeBtn('View Track', '#aaccff', '#0a1828', '#334466');
    viewBtn.addEventListener('click', () => {
      const prevZoom = this.cameras.main.zoom;
      const prevX    = this.cameras.main.worldView.centerX;
      const prevY    = this.cameras.main.worldView.centerY;

      overlay.style.display = 'none';
      if (this.mmContainer) this.mmContainer.style.display = 'none';
      this.zoomToFitTrack();

      const backBtn = document.createElement('button');
      backBtn.textContent = '‹ Results';
      backBtn.style.cssText = [
        'position:fixed', 'bottom:20px', 'left:50%', 'transform:translateX(-50%)',
        'padding:10px 24px', 'font:bold 14px Arial,sans-serif',
        'color:#aaccff', 'background:rgba(10,24,40,0.92)', 'border:1px solid #334466',
        'border-radius:6px', 'cursor:pointer', 'z-index:1003',
      ].join(';');
      backBtn.addEventListener('click', () => {
        backBtn.remove();
        this.viewTrackBackBtn = null;
        overlay.style.display = 'flex';
        overlay.scrollTop = 0;
        if (this.mmContainer) this.applyMmSnap(this.mmContainer);
        const cam   = this.cameras.main;
        const proxy = { x: cam.worldView.centerX, y: cam.worldView.centerY, zoom: cam.zoom };
        this.tweens.add({
          targets: proxy, x: prevX, y: prevY, zoom: prevZoom,
          duration: 500, ease: 'Quad.easeInOut',
          onUpdate: () => { cam.setZoom(proxy.zoom); cam.centerOn(proxy.x, proxy.y); },
        });
      });
      document.body.appendChild(backBtn);
      this.viewTrackBackBtn = backBtn;
    });
    actions.appendChild(playAgainBtn);
    actions.appendChild(exitBtn);
    actions.appendChild(viewBtn);
    card.appendChild(actions);

    if (isLoggedIn && this.trackEntry.postUrl) {
      const upvoteHint = document.createElement('div');
      upvoteHint.textContent = 'Enjoyed this track? Upvote the post to help it get noticed.';
      upvoteHint.style.cssText = [
        'font:12px Arial,sans-serif', 'color:#666699', 'text-align:center',
        'border-top:1px solid #222244', 'padding-top:8px', 'line-height:1.4',
      ].join(';');
      card.appendChild(upvoteHint);
    }

    overlay.appendChild(card);
    document.body.appendChild(overlay);
    this.finishOverlayEl = overlay;
    requestAnimationFrame(() => {
      overlay.style.opacity = '1';
      card.style.transform = 'translateY(0) scale(1)';
    });

    this.renderRaceResults(contentEl, score);

    if (isLoggedIn) {
      if (this.mineTrackId) {
        const id = this.mineTrackId;
        if (id.startsWith('local-')) {
          // Local draft: mark verified locally, no server track to upload ghost to yet.
          markLocalDraftVerified(id);
          if (statusEl) statusEl.textContent = 'Track verified ✓';
        } else {
          // Published track test run: verify solvability (fire-and-forget) and
          // upload the maker's run as a ghost so others can race against them.
          verifyMineTrack(id).catch(() => console.warn('[verify mine track]', id));
          if (this.currentGhost) {
            this.currentGhost = { ...this.currentGhost, trackId: id };
          }
          this.uploadGhost(statusEl);
        }
      } else {
        this.uploadGhost(statusEl);
      }
    }
  }

  // TEMPORARY: remove fake ghost entries for the current track (Shift+X)
  private cleanupDebugGhosts(): void {
    const trackId = this.trackEntry.id;
    const DEBUG_USERS = ['GhostRacer1', 'SpeedDemon99'];
    for (const u of DEBUG_USERS) {
      fetch(`/api/debug/ghost/${encodeURIComponent(trackId)}/${encodeURIComponent(u)}`, {
        method: 'DELETE',
      })
        .then(r => r.json())
        .then(d => console.log('[debug delete]', d))
        .catch(e => console.error('[debug delete]', e));
    }
    console.log(`[debug cleanup] removing ${DEBUG_USERS.join(', ')} from ${trackId}…`);
  }

  private fetchPersonalBest(): void {
    if (!isLoggedIn) {
      this.fetchAiGhostFallback();
      return;
    }
    const { id: trackId } = this.trackEntry;
    fetch(`/api/ghost/${encodeURIComponent(trackId)}/${encodeURIComponent(username)}`)
      .then(async (res) => {
        if (res.status === 404) { this.fetchAiGhostFallback(); return; }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { ghost: string };
        this.initGhosts([deserializeGhost(data.ghost)]);
      })
      .catch((err) => console.warn('[personal best fetch]', err));
  }

  private fetchAiGhostFallback(): void {
    fetchOrGenerateAiGhost(this.trackEntry.id, 'average', this.trackEntry, gridPx)
      .then((ghost) => {
        if (!ghost || this.ghostStates.length > 0) return;
        this.initGhosts([ghost]);
      })
      .catch((err) => console.warn('[ai ghost fallback]', err));
  }

  private initGhosts(ghosts: GhostData[]): void {
    for (let i = 0; i < Math.min(ghosts.length, 3); i++) {
      const ghost = ghosts[i];
      const { tint, trail } = GHOST_COLORS[i];

      const carImg = this.add.image(
        ghost.startGX * gridPx,
        ghost.startGY * gridPx,
        `ghost-car-${i}`,
      ).setAngle(this.trackEntry.startHeading ?? 90).setDepth(9).setAlpha(0.55);

      // Soft glow halo behind the ghost car — tweened alongside carImg.
      const glowImg = this.add.arc(
        ghost.startGX * gridPx,
        ghost.startGY * gridPx,
        gridPx * 0.95,
      ).setFillStyle(tint, 0.18).setDepth(8);

      const trailGfx = this.add.graphics().setDepth(2);

      const state: GhostState = {
        data: ghost, carImg, glowImg, trailGfx, trailSegs: [],
        gx: ghost.startGX, gy: ghost.startGY,
        moveIdx: 0, tint, trailTint: trail,
      };

      // Fast-forward silently if the ghost loaded after the player already moved.
      for (let j = 0; j < this.turn; j++) this.stepGhostState(state, true);

      this.ghostStates.push(state);
    }
  }

  private advanceGhosts(): void {
    for (const state of this.ghostStates) this.stepGhostState(state, false);
  }

  private stepGhostState(state: GhostState, silent: boolean): void {
    if (state.moveIdx >= state.data.moves.length) {
      state.carImg.setVisible(false);
      state.glowImg.setVisible(false);
      return;
    }

    const move   = state.data.moves[state.moveIdx];
    const fromGX = state.gx;
    const fromGY = state.gy;
    state.moveIdx++;

    if (!move.crash) {
      if (!silent) {
        pushTrailSeg(state.trailSegs, {
          fromGX, fromGY, toGX: move.gx, toGY: move.gy,
          color: state.trailTint, crash: false,
        });
        redrawTrailGfx(state.trailGfx, state.trailSegs);
      }

      state.gx = move.gx;
      state.gy = move.gy;

      const dx = move.gx - fromGX, dy = move.gy - fromGY;
      if (dx !== 0 || dy !== 0) {
        state.carImg.setAngle(Math.atan2(dx, -dy) * (180 / Math.PI));
      }

      if (!silent) {
        this.tweens.add({
          targets:  [state.carImg, state.glowImg],
          x:        state.gx * gridPx,
          y:        state.gy * gridPx,
          duration: 180,
          ease:     'Quad.easeInOut',
          onComplete: () => {
            if (state.data.author) this.showGhostLabel(state);
          },
        });
      } else {
        state.carImg.setPosition(state.gx * gridPx, state.gy * gridPx);
        state.glowImg.setPosition(state.gx * gridPx, state.gy * gridPx);
      }
    } else {
      // Crash — ghost stays at current position; draw dim trail to the attempted cell.
      if (!silent) {
        pushTrailSeg(state.trailSegs, {
          fromGX, fromGY, toGX: move.gx, toGY: move.gy,
          color: 0xff9933, crash: true,
        });
        redrawTrailGfx(state.trailGfx, state.trailSegs);
      }
      // state.gx/gy unchanged — ghost returns to safe position just like the real car
    }
  }

  private uploadGhost(statusEl: HTMLElement | null): void {
    if (!this.currentGhost) return;

    const setStatus = (msg: string, color = '#8899cc') => {
      if (statusEl) { statusEl.textContent = msg; statusEl.style.color = color; }
    };

    const ghost        = this.currentGhost;
    fetch('/api/ghost', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ trackId: ghost.trackId, score: ghost.score, ghost: serializeGhost(ghost) }),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { rank?: number; isPB?: boolean; previousBest?: number };
        if (data.isPB) {
          const label = data.previousBest === undefined ? 'Uploaded!' : 'New Personal Best!';
          setStatus(`${label} · Rank #${data.rank ?? '?'}`, '#88ccff');
          this.spawnConfetti();
          playPersonalBest();
        } else {
          setStatus(`Your best: ${data.previousBest!.toFixed(2)} · Rank #${data.rank ?? '?'}`, '#8899cc');
        }
      })
      .catch((err) => {
        console.error('[ghost upload]', err);
        setStatus('Upload failed', '#ff6655');
      });
  }

  private renderRaceResults(container: HTMLElement, playerScore: number): void {
    const ghostLabel = (author: string | undefined, slotIdx: number): string => {
      if (!author) return `Ghost ${slotIdx + 1}`;
      // Normalise old server-stored format [AI:skilled] → [bot] Skilled
      const aiMatch = author.match(/^\[AI:(\w+)\]$/);
      if (aiMatch) {
        const s = aiMatch[1];
        return `[bot] ${s.charAt(0).toUpperCase()}${s.slice(1)}`;
      }
      // Player's own PB ghost — distinguish from their live result
      if (author === username) return `${author} Ghost`;
      return author;
    };

    type Racer = { label: string; score: number; isPlayer: boolean };
    const racers: Racer[] = [
      { label: username || 'You', score: playerScore, isPlayer: true },
      ...this.ghostStates.map((s, i) => ({
        label:    ghostLabel(s.data.author, i),
        score:    s.data.score,
        isPlayer: false,
      })),
    ].sort((a, b) => a.score - b.score);

    container.innerHTML = '';

    const title = document.createElement('div');
    title.textContent = 'THIS RACE';
    title.style.cssText = 'font:bold 11px Arial,sans-serif;color:#666699;letter-spacing:0.1em;margin-bottom:6px;';
    container.appendChild(title);

    const MEDALS = ['🥇', '🥈', '🥉', '  '];
    const rows: HTMLElement[] = [];
    racers.forEach((r, i) => {
      const row = document.createElement('div');
      row.style.cssText = [
        'display:flex', 'align-items:baseline', 'gap:8px',
        'padding:4px 6px', 'border-radius:4px', 'font:14px monospace',
        r.isPlayer ? 'background:rgba(68,136,255,0.15)' : '',
        'opacity:0', 'transform:translateX(-10px)',
        `transition:opacity 0.25s ease-out ${i * 60}ms, transform 0.25s ease-out ${i * 60}ms`,
      ].join(';');

      const medal = document.createElement('span');
      medal.textContent = MEDALS[Math.min(i, MEDALS.length - 1)];
      medal.style.cssText = 'width:1.6em;text-align:center;flex-shrink:0;';

      const name = document.createElement('span');
      name.textContent = r.label;
      name.style.cssText = `flex:1;color:${r.isPlayer ? '#88ccff' : '#aaaacc'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;

      const scoreEl = document.createElement('span');
      scoreEl.textContent = r.score.toFixed(2);
      scoreEl.style.cssText = `color:${r.isPlayer ? '#aaddff' : '#888899'};flex-shrink:0;`;

      row.appendChild(medal);
      row.appendChild(name);
      row.appendChild(scoreEl);
      container.appendChild(row);
      rows.push(row);
    });
    requestAnimationFrame(() => {
      for (const row of rows) { row.style.opacity = '1'; row.style.transform = 'translateX(0)'; }
    });

    const lbBtn = document.createElement('button');
    lbBtn.textContent = 'All-Time Leaderboard ›';
    lbBtn.style.cssText = [
      'margin-top:12px', 'width:100%', 'padding:8px',
      'background:transparent', 'border:1px solid #333366', 'border-radius:5px',
      'color:#6666aa', 'font:13px Arial,sans-serif', 'cursor:pointer',
    ].join(';');
    lbBtn.addEventListener('click', () => this.switchToLeaderboard(container));
    container.appendChild(lbBtn);
  }

  private switchToLeaderboard(container: HTMLElement): void {
    container.innerHTML = '<div style="text-align:center;color:#555588;padding:16px;font:14px Arial">Loading…</div>';

    const trackId = this.trackEntry.id;
    const url = isLoggedIn
      ? `/api/leaderboard/${encodeURIComponent(trackId)}/around/${encodeURIComponent(username)}?above=3&below=3`
      : `/api/leaderboard/${encodeURIComponent(trackId)}?limit=10`;

    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as {
          entries?: Array<{ username: string; score: number; rank?: number; isMe?: boolean }>;
          total?: number;
        };
        const entries = data.entries ?? [];
        container.innerHTML = '';

        const header = document.createElement('div');
        header.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;';
        const headerTitle = document.createElement('span');
        headerTitle.textContent = 'ALL-TIME';
        headerTitle.style.cssText = 'font:bold 11px Arial,sans-serif;color:#666699;letter-spacing:0.1em;';
        header.appendChild(headerTitle);
        if (data.total != null) {
          const tot = document.createElement('span');
          tot.textContent = `${data.total} racers`;
          tot.style.cssText = 'font:11px Arial,sans-serif;color:#444466;';
          header.appendChild(tot);
        }
        container.appendChild(header);

        if (entries.length === 0) {
          const empty = document.createElement('div');
          empty.textContent = 'No entries yet.';
          empty.style.cssText = 'color:#555588;font:13px Arial;text-align:center;padding:8px;';
          container.appendChild(empty);
        }

        entries.forEach((e, i) => {
          const rankNum = e.rank ?? (i + 1);
          const row = document.createElement('div');
          row.style.cssText = [
            'display:flex', 'gap:8px', 'padding:4px 6px', 'border-radius:4px',
            'font:14px monospace',
            e.isMe ? 'background:rgba(68,136,255,0.15)' : '',
          ].join(';');

          const rankEl = document.createElement('span');
          rankEl.textContent = `#${rankNum}`;
          rankEl.style.cssText = 'width:2.5em;flex-shrink:0;color:#555577;';

          const name = document.createElement('span');
          name.textContent = e.username;
          name.style.cssText = `flex:1;color:${e.isMe ? '#88ccff' : '#aaaacc'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;

          const scoreEl = document.createElement('span');
          scoreEl.textContent = e.score.toFixed(2);
          scoreEl.style.cssText = `color:${e.isMe ? '#aaddff' : '#888899'};flex-shrink:0;`;

          row.appendChild(rankEl);
          row.appendChild(name);
          row.appendChild(scoreEl);
          container.appendChild(row);
        });

        const backBtn = document.createElement('button');
        backBtn.textContent = '‹ Race Results';
        backBtn.style.cssText = [
          'margin-top:12px', 'width:100%', 'padding:8px',
          'background:transparent', 'border:1px solid #333366', 'border-radius:5px',
          'color:#6666aa', 'font:13px Arial,sans-serif', 'cursor:pointer',
        ].join(';');
        backBtn.addEventListener('click', () => {
          if (this.currentGhost) this.renderRaceResults(container, this.currentGhost.score);
        });
        container.appendChild(backBtn);
      })
      .catch(() => {
        container.innerHTML = '<div style="color:#ff6655;text-align:center;padding:16px;font:13px Arial">Leaderboard unavailable</div>';
      });
  }


  // ── Camera framing ────────────────────────────────────────────────────────────

  private panTo(wx: number, wy: number, duration: number, onComplete?: () => void) {
    const cam  = this.cameras.main;
    cam.stopFollow();
    const view = cam.worldView;
    const proxy = { x: view.centerX, y: view.centerY };
    this.tweens.add({
      targets:    proxy,
      x:          wx,
      y:          wy,
      duration,
      ease:       'Quad.easeOut',
      onUpdate:   () => cam.centerOn(proxy.x, proxy.y),
      onComplete: () => onComplete?.(),
    });
  }

  private zoomToFitTrack(): void {
    const bounds  = trackBounds(this.trackPieces);
    const pad     = gridPx * 4;
    const cam     = this.cameras.main;
    const zoomX   = cam.width  / (bounds.width  + pad * 2);
    const zoomY   = cam.height / (bounds.height + pad * 2);
    const zoom    = Math.min(zoomX, zoomY, 2.5);
    const cx      = bounds.x + bounds.width  / 2;
    const cy      = bounds.y + bounds.height / 2;
    cam.stopFollow();
    const proxy   = { x: cam.worldView.centerX, y: cam.worldView.centerY, zoom: cam.zoom };
    this.tweens.add({
      targets:  proxy,
      x: cx, y: cy, zoom,
      duration: 700,
      ease:     'Quad.easeInOut',
      onUpdate: () => { cam.setZoom(proxy.zoom); cam.centerOn(proxy.x, proxy.y); this.updateHud(); },
    });
  }

  private framePicker() {
    // Check for a coach message due at this turn (before enabling input).
    const coach = this.trackEntry.coachMessages?.find(
      c => c.turn === this.turn && !this.shownCoachTurns.has(c.turn),
    );
    if (coach) {
      this.shownCoachTurns.add(coach.turn);
      this.showCoachDialog(coach.title, coach.body, () => this.framePicker());
      return;
    }

    this.hoverTarget = null;
    const pickR = Math.floor(gridPx / 2) - 1;
    const pad   = pickR + 8;
    const natX  = this.gx + this.velX;
    const natY  = this.gy + this.velY;

    // Bounding box that must be fully visible: car position + all 9 pick targets.
    let x0 = Math.min(this.gx, natX - 1) * gridPx - pad;
    let y0 = Math.min(this.gy, natY - 1) * gridPx - pad;
    let x1 = Math.max(this.gx, natX + 1) * gridPx + pad;
    let y1 = Math.max(this.gy, natY + 1) * gridPx + pad;

    // Look-ahead: extend the box 3 grid cells further along the velocity direction
    // so the camera reveals a bit of track beyond the pick targets.
    const speed = Math.hypot(this.velX, this.velY);
    if (speed > 0) {
      const LOOK = 3 * gridPx;
      const lx   = natX * gridPx + (this.velX / speed) * LOOK;
      const ly   = natY * gridPx + (this.velY / speed) * LOOK;
      x0 = Math.min(x0, lx - pad);
      y0 = Math.min(y0, ly - pad);
      x1 = Math.max(x1, lx + pad);
      y1 = Math.max(y1, ly + pad);
    }

    const cx    = (x0 + x1) / 2;
    const cy    = (y0 + y1) / 2;
    const bboxW = x1 - x0;
    const bboxH = y1 - y0;

    const cam  = this.cameras.main;
    const view = cam.worldView;
    const done = () => { this.picking = true; this.drawUI(); this.updateHud(); this.startPickAnim(); };

    // Reserve a column when the minimap is in the top-right (overlaps the picker area).
    const mmPxW     = (this.minimapCanvas && this.mmSnap === 'top-right') ? this.mmW + 18 : 0;
    const mmInset   = mmPxW / cam.zoom;                        // world-space equivalent
    const safeRight = view.right - mmInset;

    // Already fully in the safe viewport — no adjustment needed.
    const alreadyVisible =
      view.x <= x0 && safeRight >= x1 &&
      view.y <= y0 && view.bottom >= y1;
    if (alreadyVisible) { done(); return; }

    // Pan target: shift camera right so bbox centres in the safe (non-minimap) area.
    const panX = cx + mmInset / 2;

    // Fits at current zoom but is off-screen — pan only.
    const safeViewW = (cam.width - mmPxW) / cam.zoom;
    const viewH     = cam.height / cam.zoom;
    if (bboxW <= safeViewW && bboxH <= viewH) {
      this.panTo(panX, cy, 240, done);
      return;
    }

    // Doesn't fit at current zoom — zoom out to fit while panning.
    const targetZoom = Math.max(
      Math.min((cam.width - mmPxW) / bboxW, cam.height / bboxH) * 0.92,
      MIN_ZOOM,
    );
    const finalPanX = cx + mmPxW / (2 * targetZoom);
    cam.stopFollow();
    const proxy = { x: view.centerX, y: view.centerY, zoom: cam.zoom };
    this.tweens.add({
      targets:    proxy,
      x: finalPanX, y: cy, zoom: targetZoom,
      duration:   300,
      ease:       'Quad.easeOut',
      onUpdate:   () => { cam.setZoom(proxy.zoom); cam.centerOn(proxy.x, proxy.y); this.updateHud(); },
      onComplete: () => done(),
    });
  }

  // ── Drawing ───────────────────────────────────────────────────────────────────

  private updateHover(ptr: Phaser.Input.Pointer): void {
    const wp   = this.cameras.main.getWorldPoint(ptr.x, ptr.y);
    const natX = this.gx + this.velX;
    const natY = this.gy + this.velY;
    const hitR = Math.floor(gridPx / 2) + 4;

    let found: { tx: number; ty: number; valid: boolean } | null = null;
    outer:
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = natX + dx, ty = natY + dy;
        const twx = tx * gridPx, twy = ty * gridPx;
        if ((wp.x - twx) ** 2 + (wp.y - twy) ** 2 <= hitR * hitR) {
          const valid = !intersectsBarrier(this.gx * gridPx, this.gy * gridPx, twx, twy, this.trackPieces);
          found = { tx, ty, valid };
          break outer;
        }
      }
    }

    const prev = this.hoverTarget;
    if (found?.tx !== prev?.tx || found?.ty !== prev?.ty) {
      this.hoverTarget = found;
      this.drawUI();
    }
  }

  private startPickAnim(): void {
    cancelAnimationFrame(this.pickRafId);
    const tick = () => {
      if (!this.picking || this.crashing || this.paused) {
        this.pickRafId = 0;
        return;
      }
      this.drawUI();
      this.pickRafId = requestAnimationFrame(tick);
    };
    this.pickRafId = requestAnimationFrame(tick);
  }

  private stopPickAnim(): void {
    cancelAnimationFrame(this.pickRafId);
    this.pickRafId = 0;
  }

  private static _crashCssInjected = false;

  private showCrashPopup(worldX: number, worldY: number): void {
    if (!Game._crashCssInjected) {
      Game._crashCssInjected = true;
      const style = document.createElement('style');
      style.textContent = `
        @keyframes crashBounce {
          0%   { transform: translate(-50%,-50%) scale(0.3); opacity: 1; }
          35%  { transform: translate(-50%,-80%) scale(1.25); opacity: 1; }
          55%  { transform: translate(-50%,-88%) scale(0.92); opacity: 1; }
          72%  { transform: translate(-50%,-94%) scale(1.06); opacity: 1; }
          100% { transform: translate(-50%,-115%) scale(1); opacity: 0; }
        }
        .crash-popup {
          position: fixed;
          pointer-events: none;
          font-family: "Arial Black", Arial, sans-serif;
          font-size: 22px;
          font-weight: 900;
          color: #ff3300;
          text-shadow: 0 0 10px #ff0000cc, 0 2px 4px #000;
          letter-spacing: 0.1em;
          animation: crashBounce 0.9s ease-out forwards;
          z-index: 9999;
          user-select: none;
        }
      `;
      document.head.appendChild(style);
    }

    const cam  = this.cameras.main;
    const rect = this.game.canvas.getBoundingClientRect();
    const sx   = rect.left + (worldX - cam.scrollX) * cam.zoom;
    const sy   = rect.top  + (worldY - cam.scrollY) * cam.zoom;

    const el = document.createElement('div');
    el.className = 'crash-popup';
    el.textContent = 'CRASH!';
    el.style.left = `${sx}px`;
    el.style.top  = `${sy}px`;
    document.body.appendChild(el);
    el.addEventListener('animationend', () => el.remove());
  }

  private showGhostLabel(state: GhostState): void {
    const cam  = this.cameras.main;
    const rect = this.game.canvas.getBoundingClientRect();
    const sx   = rect.left + (state.carImg.x - cam.scrollX) * cam.zoom;
    const sy   = rect.top  + (state.carImg.y - cam.scrollY) * cam.zoom;

    const el = document.createElement('div');
    el.textContent = state.data.author!;
    el.style.cssText = [
      'position:fixed', 'pointer-events:none', 'z-index:9998',
      `left:${sx}px`, `top:${sy - 18}px`,
      'transform:translate(-50%,-100%)',
      'font:bold 11px Arial,sans-serif',
      `color:#${state.tint.toString(16).padStart(6,'0')}`,
      'text-shadow:0 1px 3px #000',
      'opacity:1',
      'transition:opacity 0.6s ease, transform 0.9s ease',
      'white-space:nowrap',
    ].join(';');
    document.body.appendChild(el);

    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.opacity   = '0';
      el.style.transform = 'translate(-50%,-220%)';
    }));
    el.addEventListener('transitionend', () => el.remove(), { once: true });
  }

  private spawnCommitRipple(worldX: number, worldY: number): void {
    const ring = this.add.graphics();
    ring.lineStyle(2, 0xffffff, 0.7);
    ring.strokeCircle(0, 0, gridPx * 0.55);
    ring.setPosition(worldX, worldY);
    ring.setDepth(12);
    this.tweens.add({
      targets: ring,
      scaleX: 2.2, scaleY: 2.2, alpha: 0,
      duration: 280,
      ease: 'Quad.easeOut',
      onComplete: () => ring.destroy(),
    });
  }

  private spawnCheckpointRing(worldX: number, worldY: number, carAngle: number): void {
    // Two staggered rings (tight/fast + wide/slow) instead of one, plus a
    // directional sparkle burst spraying from the car's heading.
    const mkRing = (color: number, maxScale: number, duration: number, delay: number) => {
      const ring = this.add.graphics();
      ring.lineStyle(3, color, 1.0);
      ring.strokeCircle(0, 0, gridPx);
      ring.setPosition(worldX, worldY);
      ring.setDepth(10);
      ring.setAlpha(0);
      this.tweens.add({
        targets: ring, alpha: 1, duration: 70, delay,
        onComplete: () => {
          this.tweens.add({
            targets: ring, scaleX: maxScale, scaleY: maxScale, alpha: 0,
            duration, ease: 'Quad.easeOut',
            onComplete: () => ring.destroy(),
          });
        },
      });
    };
    mkRing(0x33ee88, 3.5, 550, 0);
    mkRing(0x88ffee, 2.3, 400, 90);

    this.spawnCheckpointBurst(worldX, worldY, carAngle);
  }

  // Untouched checkpoint sprites breathe faster/wider the closer the car
  // gets — barely perceptible far away, unmissable right on top of it.
  // Driven by requestAnimationFrame (Phaser's own update() is unreliable
  // here — see feedback_phaser4_workarounds memory).
  private startCheckpointPulse(): void {
    cancelAnimationFrame(this.checkpointPulseRafId);
    const tick = (time: number) => {
      if (!this.paused && !this.won) this.updateCheckpointPulse(time);
      this.checkpointPulseRafId = requestAnimationFrame(tick);
    };
    this.checkpointPulseRafId = requestAnimationFrame(tick);
  }

  private updateCheckpointPulse(time: number): void {
    if (!this.carImg) return;
    const NEAR = gridPx * 1.5, FAR = gridPx * 10;
    const targets: number[] = [];
    for (let i = 0; i < this.checkpointIndices.length; i++) {
      if (!this.checkpointTouched[i]) targets.push(this.checkpointIndices[i]);
    }
    if (this.finishActive && this.finishIndex >= 0) targets.push(this.finishIndex);
    for (const mi of targets) {
      const img = this.markerImgList[mi];
      if (!img?.active) continue;
      const dist = Math.hypot(img.x - this.carImg.x, img.y - this.carImg.y);
      const t     = Math.min(Math.max(1 - (dist - NEAR) / (FAR - NEAR), 0), 1); // 0 far, 1 close
      const amp   = 0.005 + t * 0.05;
      const speed = 0.0035 + t * 0.006;
      img.setScale(1 + Math.sin(time * speed) * amp);
    }
  }

  // Short-lived directional burst spraying from the car's current heading.
  // carAngle follows the sprite's heading convention (0 = up, atan2(vx,-vy));
  // particle "angle" is the standard screen convention (0 = right,
  // atan2(vy,vx)), hence the -90.
  private spawnDirectionalBurst(
    worldX: number, worldY: number, carAngle: number,
    opts: {
      speedMin: number; speedMax: number; spread: number;
      scaleStart: number; tint: number[]; lifespan: number;
      quantity: number; depth: number;
    },
  ): void {
    const sprayAngle = carAngle - 90;
    try {
      const emitter = this.add.particles(worldX, worldY, 'spark', {
        speed:    { min: opts.speedMin, max: opts.speedMax },
        angle:    { min: sprayAngle - opts.spread, max: sprayAngle + opts.spread },
        scale:    { start: opts.scaleStart, end: 0 },
        alpha:    { start: 1, end: 0 },
        tint:     opts.tint,
        lifespan: opts.lifespan,
        emitting: false,
      });
      emitter.setDepth(opts.depth);
      emitter.explode(opts.quantity);
      this.time.delayedCall(opts.lifespan + 70, () => emitter.destroy());
    } catch (e) {
      console.warn('[directional burst]', e);
    }
  }

  private spawnFinishBurst(worldX: number, worldY: number, carAngle: number): void {
    this.spawnDirectionalBurst(worldX, worldY, carAngle, {
      speedMin: 60, speedMax: 220, spread: 25,
      scaleStart: 1.6,
      tint:     [0xffee00, 0xff8800, 0xffffff, 0xffcc44],
      lifespan: 580,
      quantity: 24,
      depth:    12,
    });
  }

  private spawnCheckpointBurst(worldX: number, worldY: number, carAngle: number): void {
    this.spawnDirectionalBurst(worldX, worldY, carAngle, {
      speedMin: 30, speedMax: 120, spread: 30,
      scaleStart: 1.1,
      tint:     [0x33ee88, 0x88ffee, 0xffffff, 0xffee66],
      lifespan: 350,
      quantity: 14,
      depth:    10,
    });
  }

  private spawnFinishFlash(): void {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;background:#ffffff;opacity:0.72;pointer-events:none;z-index:1001;transition:opacity 0.5s ease-out;';
    document.body.appendChild(el);
    requestAnimationFrame(() => requestAnimationFrame(() => { el.style.opacity = '0'; }));
    el.addEventListener('transitionend', () => el.remove());
  }

  private drawUI() {
    this.velGfx.clear();
    this.pickGfx.clear();

    const t     = performance.now();
    const carWX = this.gx * gridPx;
    const carWY = this.gy * gridPx;
    const natWX = (this.gx + this.velX) * gridPx;
    const natWY = (this.gy + this.velY) * gridPx;

    // Yellow line points to the hovered valid target; falls back to natural position.
    const hovCrash   = this.hoverTarget && !this.hoverTarget.valid;
    const lineToWX   = this.hoverTarget?.valid ? this.hoverTarget.tx * gridPx : natWX;
    const lineToWY   = this.hoverTarget?.valid ? this.hoverTarget.ty * gridPx : natWY;

    this.velGfx.lineStyle(1.5, 0xffee00, 0.7);
    this.velGfx.beginPath();
    this.velGfx.moveTo(carWX, carWY);
    this.velGfx.lineTo(lineToWX, lineToWY);
    this.velGfx.strokePath();
    this.velGfx.fillStyle(0xffee00, 0.6);
    this.velGfx.fillCircle(lineToWX, lineToWY, 2.5);

    // Red preview line to hovered crash dot.
    if (hovCrash) {
      const hx = this.hoverTarget!.tx * gridPx;
      const hy = this.hoverTarget!.ty * gridPx;
      this.velGfx.lineStyle(1.5, 0xff3300, 0.55);
      this.velGfx.beginPath();
      this.velGfx.moveTo(carWX, carWY);
      this.velGfx.lineTo(hx, hy);
      this.velGfx.strokePath();
    }

    const natGX        = this.gx + this.velX;
    const natGY        = this.gy + this.velY;
    const pickR        = Math.floor(gridPx / 2) - 1;
    const breathe      = Math.sin(t * 0.0039) * 0.5 + 0.5; // 0→1, ~1.6 s cycle
    const dangerPulse  = Math.sin(t * 0.0055) * 0.5 + 0.5;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = natGX + dx, ty = natGY + dy;
        const twx = tx * gridPx, twy = ty * gridPx;
        const valid     = !intersectsBarrier(carWX, carWY, twx, twy, this.trackPieces);
        const isNatural = dx === 0 && dy === 0;
        const isHovered = this.hoverTarget?.tx === tx && this.hoverTarget?.ty === ty;

        if (!valid) {
          const r   = isHovered ? pickR + 2 : pickR;
          const arm = Math.max(Math.round(r * 0.55), 3);

          // Outer danger glow ring.
          const glowR = r + 3 + dangerPulse * 3;
          this.pickGfx.lineStyle(2, 0xff3300, 0.2 + dangerPulse * 0.3);
          this.pickGfx.strokeCircle(twx, twy, glowR);

          this.pickGfx.fillStyle(isHovered ? 0x880000 : 0x550000, 0.80);
          this.pickGfx.fillCircle(twx, twy, r);
          this.pickGfx.lineStyle(1.5, isHovered ? 0xff3333 : 0xaa0000, 0.90);
          this.pickGfx.strokeCircle(twx, twy, r);
          this.pickGfx.lineStyle(2, 0xdd2222, 1.0);
          this.pickGfx.beginPath();
          this.pickGfx.moveTo(twx - arm, twy - arm);
          this.pickGfx.lineTo(twx + arm, twy + arm);
          this.pickGfx.moveTo(twx + arm, twy - arm);
          this.pickGfx.lineTo(twx - arm, twy + arm);
          this.pickGfx.strokePath();
          continue;
        }

        // Breathing size + alpha for non-hovered valid dots (float radius = smooth).
        const r     = isHovered ? pickR + 2 : pickR * (0.88 + breathe * 0.24);
        const alpha = isHovered ? 1.0 : 0.68 + breathe * 0.22;
        const fill  = isNatural ? 0xffee00 : 0x33ee88;
        this.pickGfx.fillStyle(fill, alpha);
        this.pickGfx.fillCircle(twx, twy, r);
        this.pickGfx.lineStyle(isHovered ? 2 : 1, 0xffffff, isHovered ? 1.0 : 0.35);
        this.pickGfx.strokeCircle(twx, twy, r);
      }
    }
  }

  private drawTrailSegment(fromGX: number, fromGY: number, toGX: number, toGY: number, crash: boolean): void {
    pushTrailSeg(this.trailSegs, {
      fromGX, fromGY, toGX, toGY,
      color: crash ? 0xff4422 : 0xff33ff,
      crash,
    });
    redrawTrailGfx(this.trailGfx, this.trailSegs);
  }

  private drawGrid() {
    this.dotGfx.clear();

    const b      = trackBounds(this.trackPieces);
    const margin = Math.max(b.width, b.height, 1200);

    // Snap grid origin to gridPx so lines always fall on integer grid coords.
    const xMin = Math.floor((b.x - margin) / gridPx) * gridPx;
    const yMin = Math.floor((b.y - margin) / gridPx) * gridPx;
    const xMax = Math.ceil((b.x + b.width  + margin) / gridPx) * gridPx;
    const yMax = Math.ceil((b.y + b.height + margin) / gridPx) * gridPx;

    const major = 5; // major line every 5 cells

    // Minor lines — batch all in one path call each axis
    this.dotGfx.lineStyle(1, 0x15153a, 0.9);
    this.dotGfx.beginPath();
    for (let x = xMin; x <= xMax; x += gridPx) {
      if ((x / gridPx) % major === 0) continue;
      this.dotGfx.moveTo(x, yMin);
      this.dotGfx.lineTo(x, yMax);
    }
    for (let y = yMin; y <= yMax; y += gridPx) {
      if ((y / gridPx) % major === 0) continue;
      this.dotGfx.moveTo(xMin, y);
      this.dotGfx.lineTo(xMax, y);
    }
    this.dotGfx.strokePath();

    // Major lines
    this.dotGfx.lineStyle(1, 0x20205a, 1.0);
    this.dotGfx.beginPath();
    for (let x = xMin; x <= xMax; x += gridPx) {
      if ((x / gridPx) % major !== 0) continue;
      this.dotGfx.moveTo(x, yMin);
      this.dotGfx.lineTo(x, yMax);
    }
    for (let y = yMin; y <= yMax; y += gridPx) {
      if ((y / gridPx) % major !== 0) continue;
      this.dotGfx.moveTo(xMin, y);
      this.dotGfx.lineTo(xMax, y);
    }
    this.dotGfx.strokePath();
  }

  // ── Textures ──────────────────────────────────────────────────────────────────

  private makeSpark() {
    if (this.textures.exists('spark')) return;
    const t   = this.textures.createCanvas('spark', 8, 8)!;
    const ctx = t.getContext();
    const g   = ctx.createRadialGradient(4, 4, 0, 4, 4, 4);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(1, 'rgba(255,160,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 8, 8);
    t.refresh();
  }

  private makeCarTexture() {
    const HW  = Math.round(gridPx * 0.50);
    const HH  = Math.round(gridPx * 0.85);
    const PAD = Math.round(gridPx * 0.45);
    const W   = (HW + PAD) * 2;
    const H   = (HH + PAD) * 2;
    const cx  = W / 2, cy = H / 2;

    if (this.textures.exists('car')) this.textures.remove('car');
    const ct  = this.textures.createCanvas('car', W, H)!;
    const ctx = ct.getContext();

    ctx.shadowColor = 'hsl(300,100%,60%)';
    ctx.shadowBlur  = 10;
    ctx.fillStyle   = 'hsl(300,100%,60%)';
    ctx.beginPath();
    ctx.moveTo(cx,       cy - HH);
    ctx.lineTo(cx + HW,  cy + HH);
    ctx.lineTo(cx,       cy + HH * 0.35);
    ctx.lineTo(cx - HW,  cy + HH);
    ctx.closePath();
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle  = 'rgba(255,255,255,0.80)';
    ctx.beginPath();
    ctx.moveTo(cx,             cy - HH + 3);
    ctx.lineTo(cx + HW * 0.45, cy + HH * 0.2);
    ctx.lineTo(cx,             cy + HH * 0.1);
    ctx.lineTo(cx - HW * 0.45, cy + HH * 0.2);
    ctx.closePath();
    ctx.fill();

    ct.refresh();
  }

  private makeGhostTextures(): void {
    const HW  = Math.round(gridPx * 0.50);
    const HH  = Math.round(gridPx * 0.85);
    const PAD = Math.round(gridPx * 0.45);
    const W   = (HW + PAD) * 2;
    const H   = (HH + PAD) * 2;
    const cx  = W / 2, cy = H / 2;

    GHOST_COLORS.forEach(({ trail }, i) => {
      const key = `ghost-car-${i}`;
      const r   = (trail >> 16) & 0xff;
      const g   = (trail >>  8) & 0xff;
      const b   =  trail        & 0xff;
      const css = `rgb(${r},${g},${b})`;

      if (this.textures.exists(key)) this.textures.remove(key);
      const ct  = this.textures.createCanvas(key, W, H)!;
      const ctx = ct.getContext();

      ctx.shadowColor = css;
      ctx.shadowBlur  = 8;
      ctx.fillStyle   = css;
      ctx.beginPath();
      ctx.moveTo(cx,       cy - HH);
      ctx.lineTo(cx + HW,  cy + HH);
      ctx.lineTo(cx,       cy + HH * 0.35);
      ctx.lineTo(cx - HW,  cy + HH);
      ctx.closePath();
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.fillStyle  = 'rgba(255,255,255,0.55)';
      ctx.beginPath();
      ctx.moveTo(cx,              cy - HH + 3);
      ctx.lineTo(cx + HW * 0.45,  cy + HH * 0.2);
      ctx.lineTo(cx,              cy + HH * 0.1);
      ctx.lineTo(cx - HW * 0.45,  cy + HH * 0.2);
      ctx.closePath();
      ctx.fill();

      ct.refresh();
    });
  }

  // ── Debug: shift-key slow-motion (temporary) ─────────────────────────────────

  private addShiftSlow(): void {
    const down = (e: KeyboardEvent) => {
      if (e.key === 'Shift') { this.tweens.timeScale = 0.1; this.time.timeScale = 0.1; }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Shift') { this.tweens.timeScale = 1; this.time.timeScale = 1; }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup',   up);
    this.events.once('shutdown', () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup',   up);
    });
  }

  // ── Pause menu ────────────────────────────────────────────────────────────────

  private addPauseUI(): void {
    // ── Top HUD bar ───────────────────────────────────────────────────────────
    const bar = document.createElement('div');
    bar.style.cssText = [
      'position:fixed', 'top:0', 'left:0', 'right:0', 'height:40px',
      'display:flex', 'align-items:center', 'justify-content:space-between', 'gap:8px', 'padding:0 8px',
      'background:rgba(8,8,20,0.82)', 'border-bottom:1px solid rgba(80,80,140,0.35)',
      'z-index:999', 'pointer-events:none', 'user-select:none',
    ].join(';');

    const pillBtn = (svg: string): HTMLButtonElement => {
      const b = document.createElement('button');
      b.style.cssText = [
        'width:34px', 'height:30px', 'flex-shrink:0',
        'background:#2244aa', 'border:1.5px solid #6688dd', 'border-radius:5px',
        'cursor:pointer', 'padding:0', 'pointer-events:auto',
        'display:flex', 'align-items:center', 'justify-content:center',
      ].join(';');
      b.innerHTML = svg;
      return b;
    };

    const backBtn = pillBtn(`<svg width="16" height="16" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path d="M15 4 L7 12 L15 20" stroke="white" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`);
    backBtn.addEventListener('click', () => { if (!this.paused && !this.won) this.showExitConfirm(); });

    const pauseBtn = pillBtn(`<svg width="18" height="18" viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg">
      <rect x="3"  y="2" width="6" height="18" rx="1" fill="white"/>
      <rect x="13" y="2" width="6" height="18" rx="1" fill="white"/>
    </svg>`);
    pauseBtn.addEventListener('click', () => { if (!this.paused && !this.won) this.showPause(); });

    // ── Stats — TURN / CRASH / SCORE, each a small label over a bold value ─────
    const stats = document.createElement('div');
    // Color set here (not on each value div) so the hudPop flash below —
    // animated on this container's own `color` — cascades down to the
    // values instead of being hidden behind an explicit per-value color.
    stats.style.cssText = 'display:flex;align-items:center;gap:14px;color:#eef2ff;';

    const mkStat = (label: string): HTMLElement => {
      const col = document.createElement('div');
      col.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:1px;';
      const lbl = document.createElement('div');
      lbl.textContent = label;
      lbl.style.cssText = 'font:bold 9px Arial,sans-serif;letter-spacing:0.1em;color:#7788aa;';
      const val = document.createElement('div');
      val.style.cssText = 'font:bold 17px/1 Arial,sans-serif;';
      col.appendChild(lbl);
      col.appendChild(val);
      stats.appendChild(col);
      return val;
    };
    const divider = () => {
      const d = document.createElement('div');
      d.style.cssText = 'width:1px;height:22px;background:rgba(120,130,180,0.35);';
      stats.appendChild(d);
    };

    const turnVal = mkStat('TURN');
    divider();
    const crashVal = mkStat('CRASH');
    divider();
    const scoreVal = mkStat('SCORE');
    divider();
    const dvVal = mkStat('ΔV');

    bar.appendChild(backBtn);
    bar.appendChild(stats);
    bar.appendChild(pauseBtn);
    document.body.appendChild(bar);

    this.topBarEl   = bar;
    this.hudDiv     = stats;
    this.turnValEl  = turnVal;
    this.crashValEl = crashVal;
    this.scoreValEl = scoreVal;
    this.dvValEl    = dvVal;
    this.updateHud();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (this.paused) this.resumeGame();
        else if (!this.won) this.showPause();
      }
      // TEMPORARY: Shift+X cleans up fake ghosts for the current track
      if (e.key === 'X' && e.shiftKey) this.cleanupDebugGhosts();
      // TEMPORARY: Shift+R wipes cached AI ghosts for the current track (mod-gated
      // server-side — e.g. a ghost's path turns out invalid under current collision
      // rules) and regenerates them fresh.
      if (e.key === 'R' && e.shiftKey) {
        const trackId = this.trackEntry.id;
        this.showToast('Removing AI ghosts…');
        removeAiGhosts(trackId)
          .then((removed) => {
            console.log(`[ai ghosts] removed for ${trackId}: ${removed.join(', ') || 'none cached'}`);
            this.showToast('Regenerating AI ghosts…');
            return generateAndUploadAiGhosts(this.trackEntry, undefined, gridPx);
          })
          .then((seeded) => {
            this.showToast(seeded.length > 0 ? `AI ghosts rebuilt: ${seeded.join(', ')}` : 'No AI ghost could solve this track');
          })
          .catch((err: unknown) => {
            console.error('[ai ghosts remove]', err);
            this.showToast(err instanceof Error ? err.message : 'Failed to remove AI ghosts');
          });
      }
      // TEMPORARY: Shift+G generates and uploads AI ghosts for the current track
      if (e.key === 'G' && e.shiftKey) {
        console.log(`[ai ghosts] generating for ${this.trackEntry.id}…`);
        this.showToast('Generating AI ghosts…');
        generateAndUploadAiGhosts(this.trackEntry, undefined, gridPx)
          .then((seeded) => {
            console.log(`[ai ghosts] done for ${this.trackEntry.id}: ${seeded.join(', ') || 'none'}`);
            this.showToast(seeded.length > 0 ? `AI ghosts ready: ${seeded.join(', ')}` : 'No AI ghost could solve this track');
          })
          .catch((err: unknown) => {
            console.error('[ai ghosts]', err);
            this.showToast('AI ghost generation failed — see console');
          });
      }
      // TEMPORARY: Shift+A generates and uploads AI ghosts for ALL standard tracks
      if (e.key === 'A' && e.shiftKey) {
        console.log(`[ai ghosts] generating for all ${STANDARD_TRACKS.length} standard tracks…`);
        this.showToast(`Generating AI ghosts for ${STANDARD_TRACKS.length} tracks…`);
        (async () => {
          for (const track of STANDARD_TRACKS) {
            console.log(`[ai ghosts] → ${track.id}`);
            await generateAndUploadAiGhosts(track, undefined, gridPx);
          }
          console.log('[ai ghosts] all standard tracks done');
          this.showToast('All standard tracks done');
        })().catch((err: unknown) => {
          console.error('[ai ghosts all]', err);
          this.showToast('AI ghost generation failed — see console');
        });
      }
    };
    window.addEventListener('keydown', onKey);

    this.events.once('shutdown', () => {
      window.removeEventListener('keydown', onKey);
      cancelAnimationFrame(this.checkpointPulseRafId);
      this.checkpointPulseRafId = 0;
      this.topBarEl?.remove();
      this.topBarEl   = null;
      this.hudDiv     = null;
      this.turnValEl  = null;
      this.crashValEl = null;
      this.scoreValEl = null;
      this.dvValEl    = null;
      this.pauseOverlayEl?.remove();
      this.pauseOverlayEl = null;
      this.finishOverlayEl?.remove();
      this.finishOverlayEl = null;
      this.viewTrackBackBtn?.remove();
      this.viewTrackBackBtn = null;
      for (const s of this.ghostStates) { s.carImg.destroy(); s.glowImg.destroy(); s.trailGfx.destroy(); }
      this.ghostStates = [];
    });
  }

  private static _confettiCssInjected = false;

  // Brief confetti burst over the whole viewport — used to celebrate a new personal best.
  private spawnConfetti(): void {
    if (!Game._confettiCssInjected) {
      Game._confettiCssInjected = true;
      const s = document.createElement('style');
      s.textContent = `@keyframes confettiFall{0%{transform:translateY(-20px) rotate(0deg);opacity:1}100%{transform:translateY(90vh) rotate(560deg);opacity:0}}`;
      document.head.appendChild(s);
    }
    const colors = ['#ffee00', '#ff6688', '#66ddff', '#88ff88', '#ffaa44', '#cc88ff'];
    const layer = document.createElement('div');
    layer.style.cssText = 'position:fixed;inset:0;z-index:1010;pointer-events:none;overflow:hidden;';
    for (let i = 0; i < 28; i++) {
      const piece = document.createElement('div');
      const size = 6 + Math.random() * 5;
      const startX = 5 + Math.random() * 90;
      const duration = 1200 + Math.random() * 800;
      const delay = Math.random() * 300;
      piece.style.cssText = [
        'position:absolute', `left:${startX}vw`, 'top:-20px',
        `width:${size}px`, `height:${size * 0.4}px`,
        `background:${colors[i % colors.length]}`,
        `animation:confettiFall ${duration}ms ease-in ${delay}ms forwards`,
      ].join(';');
      layer.appendChild(piece);
    }
    document.body.appendChild(layer);
    setTimeout(() => layer.remove(), 2300);
  }

  private static _hudCssInjected = false;

  private updateHud(): void {
    if (!this.hudDiv) return;
    if (this.turnValEl)  this.turnValEl.textContent  = String(this.turn);
    if (this.crashValEl) this.crashValEl.textContent = String(this.crashes);
    // Once won, triggerWin() sets the precise (turns + crashes + finesse)
    // score directly — don't stomp it with the live integer estimate.
    if (this.scoreValEl && !this.won) this.scoreValEl.textContent = String(this.turn + this.crashes);
    if (this.dvValEl) this.dvValEl.textContent = Math.hypot(this.velX, this.velY).toFixed(1);
    if (this.turn > 0) {
      if (!Game._hudCssInjected) {
        Game._hudCssInjected = true;
        const s = document.createElement('style');
        s.textContent = `@keyframes hudPop{0%{transform:scale(1.45);color:#ffee00}60%{transform:scale(0.92)}100%{transform:scale(1);color:inherit}}`;
        document.head.appendChild(s);
      }
      this.hudDiv.style.animation = 'none';
      void this.hudDiv.offsetWidth; // force reflow to retrigger
      this.hudDiv.style.animation = 'hudPop 0.35s ease-out';
    }
  }

  private applyMmSnap(container: HTMLElement, restoreBtn?: HTMLElement): void {
    const rb = restoreBtn ?? this.mmRestoreBtn;
    if (this.mmSnap === 'minimized') {
      container.style.display = 'none';
      if (rb) { rb.style.display = 'flex'; }
    } else {
      container.style.display = 'block';
      if (rb) { rb.style.display = 'none'; }
      const onBottom = this.mmSnap.startsWith('bottom');
      const onLeft   = this.mmSnap.endsWith('-left');
      // Spring/bounce settle into the new corner. Cleared after it finishes so
      // a live drag right afterward isn't laggy following the pointer.
      container.style.transition = [
        'top 0.35s cubic-bezier(0.34,1.56,0.64,1)', 'bottom 0.35s cubic-bezier(0.34,1.56,0.64,1)',
        'left 0.35s cubic-bezier(0.34,1.56,0.64,1)', 'right 0.35s cubic-bezier(0.34,1.56,0.64,1)',
      ].join(',');
      container.style.top    = onBottom ? 'auto' : '48px';
      container.style.bottom = onBottom ? '8px'  : 'auto';
      container.style.left   = onLeft   ? '8px'  : 'auto';
      container.style.right  = onLeft   ? 'auto' : '8px';
      this.mmLastVisible = this.mmSnap;
      window.setTimeout(() => { container.style.transition = ''; }, 380);
    }
  }

  private showPause(): void {
    this.paused           = true;
    this.savedTweenScale  = this.tweens.timeScale;
    this.savedTimeScale   = this.time.timeScale;
    this.tweens.timeScale = 0;
    this.time.timeScale   = 0;
    if (this.mmContainer)   this.mmContainer.style.display   = 'none';
    if (this.topBarEl)      this.topBarEl.style.display      = 'none';
    this.pauseOverlayEl = this.buildPauseDOM();
    document.body.appendChild(this.pauseOverlayEl);
  }

  // Top-bar back button — a quicker "leave the race" prompt distinct from the
  // full pause menu (Continue/Restart/racer list) opened by the pause button.
  // Skips the confirm entirely if no moves (or crashes) have happened yet —
  // there's nothing to lose.
  private showExitConfirm(): void {
    if (this.paused || this.won) return;
    if (this.turn === 0) { this.exitToMenu(); return; }
    this.paused           = true;
    this.savedTweenScale  = this.tweens.timeScale;
    this.savedTimeScale   = this.time.timeScale;
    this.tweens.timeScale = 0;
    this.time.timeScale   = 0;
    if (this.mmContainer)   this.mmContainer.style.display   = 'none';
    if (this.topBarEl)      this.topBarEl.style.display      = 'none';

    const overlay = document.createElement('div');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:1002',
      'background:rgba(0,0,0,0.65)',
      'display:flex', 'align-items:center', 'justify-content:center',
    ].join(';');

    const dialog = document.createElement('div');
    dialog.style.cssText = [
      'background:#111130', 'border:1.5px solid #5555aa', 'border-radius:10px',
      'width:min(300px,calc(100% - 24px))', 'padding:18px 16px 14px',
      'display:flex', 'flex-direction:column', 'gap:10px', 'box-sizing:border-box',
    ].join(';');

    const title = document.createElement('div');
    title.textContent = 'Leave Race?';
    title.style.cssText = 'font:bold 18px "Arial Black",Arial,sans-serif;color:#e8e8ff;text-align:center;';

    const body = document.createElement('div');
    body.textContent = 'Your progress on this run will be lost.';
    body.style.cssText = 'font:13px Arial,sans-serif;color:#9999cc;text-align:center;';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;margin-top:4px;';

    const makeBtn = (label: string, color: string, bg: string, border: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = `flex:1;padding:12px 0;background:${bg};border:1px solid ${border};border-radius:8px;color:${color};font:bold 14px Arial,sans-serif;cursor:pointer;`;
      b.addEventListener('click', onClick);
      return b;
    };
    actions.appendChild(makeBtn('Cancel', '#ccccee', '#1a1a3a', '#4444aa', () => this.resumeGame()));
    actions.appendChild(makeBtn('Leave',  '#ff8888', '#2a1010', '#663333', () => this.clearPauseAndGo(() => this.exitToMenu())));

    dialog.appendChild(title);
    dialog.appendChild(body);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    this.pauseOverlayEl = overlay;
  }

  private resumeGame(): void {
    this.paused           = false;
    this.tweens.timeScale = this.savedTweenScale;
    this.time.timeScale   = this.savedTimeScale;
    this.pauseOverlayEl?.remove();
    this.pauseOverlayEl = null;
    if (this.mmContainer)   this.applyMmSnap(this.mmContainer);
    if (this.topBarEl)      this.topBarEl.style.display      = 'flex';
    if (!this.won && !this.crashing && this.picking) { this.drawUI(); this.startPickAnim(); }
  }

  private clearPauseAndGo(fn: () => void): void {
    this.paused           = false;
    this.tweens.timeScale = 1;
    this.time.timeScale   = 1;
    this.pauseOverlayEl?.remove();
    this.pauseOverlayEl = null;
    if (this.mmContainer)   this.applyMmSnap(this.mmContainer);
    if (this.topBarEl)      this.topBarEl.style.display      = 'flex';
    fn();
  }

  // Navigate on Exit/Finish-Exit.
  // If the player came from a tutorial track AND there's a pending community track
  // waiting (stored before taking the tutorial), route through ModeSelect so it
  // auto-launches that track. Otherwise restore the tab they were browsing.
  private exitToMenu(): void {
    const hasPending = !!localStorage.getItem('dv-pending-track');
    if (this.returnTab === 'editor') {
      this.scene.start('TrackEditor', { track: this.trackEntry, mineTrackId: this.mineTrackId ?? undefined });
    } else if (hasPending && this.returnTab === 'tutorial') {
      this.scene.start('ModeSelect');
    } else if (this.returnTab) {
      this.scene.start('TrackSelect', { activeTab: this.returnTab });
    } else {
      this.scene.start('ModeSelect', { skipAutoRace: true });
    }
  }

  private showCoachDialog(title: string, body: string, onDismiss: () => void): void {
    const overlay = document.createElement('div');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:9000',
      'display:flex', 'align-items:center', 'justify-content:center',
      'background:rgba(0,0,0,0.72)',
    ].join(';');

    const card = document.createElement('div');
    card.style.cssText = [
      'background:#12122a', 'border:1.5px solid #6666cc', 'border-radius:10px',
      'padding:24px 22px 20px', 'max-width:340px', 'width:90%',
      'box-sizing:border-box', 'color:#ccccee', 'font-family:Arial,sans-serif',
    ].join(';');

    const titleEl = document.createElement('div');
    titleEl.textContent = title;
    titleEl.style.cssText = 'font:bold 16px "Arial Black",Arial,sans-serif;color:#aaccff;margin-bottom:14px;';

    const bodyEl = document.createElement('div');
    bodyEl.style.cssText = 'font:14px Arial,sans-serif;line-height:1.6;color:#aaaacc;white-space:pre-wrap;margin-bottom:20px;';
    bodyEl.textContent = body;

    const btn = document.createElement('button');
    btn.textContent = 'Got it  ›';
    btn.style.cssText = [
      'display:block', 'margin:0 auto', 'padding:10px 32px',
      'background:#22224a', 'color:#ccccff',
      'border:1.5px solid #6666cc', 'border-radius:6px',
      'font:bold 15px Arial,sans-serif', 'cursor:pointer',
      'pointer-events:none',  // prevent tap bleed-through from prior scene
    ].join(';');
    setTimeout(() => { btn.style.pointerEvents = 'auto'; }, 350);

    btn.addEventListener('click', () => {
      overlay.remove();
      onDismiss();
    });

    card.appendChild(titleEl);
    card.appendChild(bodyEl);
    card.appendChild(btn);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  private showPreRaceDialog(onStart: () => void): void {

    const overlay = document.createElement('div');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:1010',
      'display:flex', 'align-items:center', 'justify-content:center',
      'background:rgba(0,0,0,0.72)',
    ].join(';');

    const card = document.createElement('div');
    card.style.cssText = [
      'background:#0d0d1e', 'border:1.5px solid #444488', 'border-radius:10px',
      'padding:20px 18px', 'width:min(300px,calc(100% - 32px))',
      'display:flex', 'flex-direction:column', 'gap:10px',
      'box-shadow:0 8px 32px rgba(0,0,0,0.85)',
    ].join(';');

    const trackNameEl = document.createElement('div');
    trackNameEl.textContent = this.trackEntry.name;
    trackNameEl.style.cssText = 'font:bold 16px "Arial Black",Arial,sans-serif;color:#aaccff;text-align:center;';
    card.appendChild(trackNameEl);

    const lineupLabel = document.createElement('div');
    lineupLabel.textContent = this.ghostStates.length === 0 ? 'SOLO RUN' : 'STARTING LINEUP';
    lineupLabel.style.cssText = 'font:bold 10px Arial,sans-serif;color:#444466;letter-spacing:0.12em;text-align:center;';
    card.appendChild(lineupLabel);

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:7px;';

    const mkRow = (dotColor: string, name: string, badge: string, badgeBg: string, nameColor: string) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;';
      const dot = document.createElement('span');
      dot.textContent = '●';
      dot.style.cssText = `font-size:10px;color:${dotColor};flex-shrink:0;`;
      const nameEl = document.createElement('span');
      nameEl.textContent = name;
      nameEl.style.cssText = `font:bold 14px Arial,sans-serif;color:${nameColor};flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
      const badgeEl = document.createElement('span');
      badgeEl.textContent = badge;
      badgeEl.style.cssText = `font:10px Arial,sans-serif;color:${badgeBg};border:1px solid ${badgeBg};border-radius:3px;padding:1px 5px;flex-shrink:0;`;
      row.appendChild(dot); row.appendChild(nameEl); row.appendChild(badgeEl);
      return row;
    };

    list.appendChild(mkRow('#88ffaa', username || 'You', 'YOU', '#44aa66', '#88ffaa'));

    for (let i = 0; i < this.ghostStates.length; i++) {
      const gs = this.ghostStates[i];
      const name = gs.data.author || `Ghost ${i + 1}`;
      const color = '#' + gs.trailTint.toString(16).padStart(6, '0');
      list.appendChild(mkRow(color, name, 'GHOST', '#555588', '#ccccee'));
    }
    card.appendChild(list);

    const raceBtn = document.createElement('button');
    raceBtn.textContent = 'RACE!';
    raceBtn.style.cssText = [
      'padding:14px', 'font:bold 20px "Arial Black",Arial,sans-serif',
      'color:#00ff88', 'background:#0a2a16', 'border:2px solid #00cc66',
      'border-radius:8px', 'cursor:pointer', 'letter-spacing:0.08em', 'margin-top:4px',
    ].join(';');
    // Block input briefly so the tap that opened this scene can't bleed through.
    raceBtn.style.pointerEvents = 'none';
    setTimeout(() => { raceBtn.style.pointerEvents = 'auto'; }, 400);
    raceBtn.addEventListener('click', () => { overlay.remove(); onStart(); });
    card.appendChild(raceBtn);

    overlay.appendChild(card);
    document.body.appendChild(overlay);
    this.events.once('shutdown', () => overlay.remove());
  }

  private buildPauseDOM(): HTMLElement {
    const overlay = document.createElement('div');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:1002',
      'background:rgba(0,0,0,0.65)',
      'display:flex', 'align-items:center', 'justify-content:center',
    ].join(';');

    const dialog = document.createElement('div');
    dialog.style.cssText = [
      'background:#111130', 'border:1.5px solid #5555aa', 'border-radius:10px',
      'width:min(320px,calc(100% - 24px))',
      'max-height:calc(100% - 24px)',
      'overflow:hidden',
      'display:flex', 'flex-direction:column', 'align-items:stretch',
      'padding:16px 14px 14px', 'box-sizing:border-box', 'gap:8px',
    ].join(';');

    const title = document.createElement('div');
    title.textContent = 'Game Paused';
    title.style.cssText = [
      'font:bold 20px "Arial Black",Arial,sans-serif',
      'color:#e8e8ff', 'text-align:center',
      'text-shadow:0 0 6px #000,-1px -1px 0 #000,1px 1px 0 #000',
    ].join(';');

    const body = document.createElement('div');
    body.innerHTML = "The race isn't over yet.<br>What would you like to do?";
    body.style.cssText = [
      'font:13px Arial,sans-serif', 'color:#9999cc', 'text-align:center',
      'margin-bottom:4px',
    ].join(';');

    const btnStyle = (color: string) => [
      'display:block', 'width:100%', 'padding:14px 0',
      'background:#1a1a3a', 'border:1px solid #4444aa', 'border-radius:8px',
      `color:${color}`, 'font:bold 18px "Arial Black",Arial,sans-serif',
      'cursor:pointer', 'text-shadow:0 0 4px #000,-1px -1px 0 #000,1px 1px 0 #000',
    ].join(';');

    const makeBtn = (label: string, color: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = btnStyle(color);
      b.addEventListener('click', onClick);
      return b;
    };

    // ── Racer list ─────────────────────────────────────────────────────────────
    const mkRacerRow = (dotColor: string, name: string, info: string, nameColor: string) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;font:13px Arial,sans-serif;';
      const dot = document.createElement('span');
      dot.textContent = '●';
      dot.style.cssText = `font-size:9px;color:${dotColor};flex-shrink:0;`;
      const nameEl = document.createElement('span');
      nameEl.textContent = name;
      nameEl.style.cssText = `color:${nameColor};flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
      const infoEl = document.createElement('span');
      infoEl.textContent = info;
      infoEl.style.cssText = 'color:#555577;font-size:12px;flex-shrink:0;';
      row.appendChild(dot); row.appendChild(nameEl); row.appendChild(infoEl);
      return row;
    };

    const racerSection = document.createElement('div');
    racerSection.style.cssText = 'border-top:1px solid #2a2a55;padding-top:8px;display:flex;flex-direction:column;gap:4px;';
    const racerLabel = document.createElement('div');
    racerLabel.textContent = 'RACERS';
    racerLabel.style.cssText = 'font:bold 10px Arial,sans-serif;color:#444466;letter-spacing:0.1em;margin-bottom:2px;';
    racerSection.appendChild(racerLabel);

    const crashStr = this.crashes > 0 ? `  ·  ${this.crashes} crash${this.crashes !== 1 ? 'es' : ''}` : '';
    racerSection.appendChild(mkRacerRow('#88ffaa', username || 'You', `Turn ${this.turn}${crashStr}`, '#88ffaa'));

    for (let i = 0; i < this.ghostStates.length; i++) {
      const gs = this.ghostStates[i];
      const name = gs.data.author || `Ghost ${i + 1}`;
      const dotColor = '#' + gs.trailTint.toString(16).padStart(6, '0');
      const gCrashes = gs.data.moves.slice(0, gs.moveIdx).filter(m => m.crash).length;
      const gCrashStr = gCrashes > 0 ? `  ·  ${gCrashes} crash${gCrashes !== 1 ? 'es' : ''}` : '';
      racerSection.appendChild(mkRacerRow(dotColor, name, `Turn ${gs.moveIdx}${gCrashStr}`, '#ccccee'));
    }

    // ── Sound toggle ─────────────────────────────────────────────────────────
    const sndRow = document.createElement('div');
    sndRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;border-top:1px solid #2a2a55;padding-top:8px;';
    const sndLabel = document.createElement('span');
    sndLabel.textContent = 'Sound';
    sndLabel.style.cssText = 'font:12px Arial,sans-serif;color:#8888aa;';
    const sndBtn = document.createElement('button');
    const renderSndBtn = () => {
      const on = !isSfxMuted();
      sndBtn.textContent = on ? '🔊 On' : '🔇 Off';
      sndBtn.style.cssText = [
        'padding:5px 10px', 'border-radius:5px', 'font:bold 12px Arial,sans-serif', 'cursor:pointer',
        on ? 'background:#22224a;color:#ccccff;border:1.5px solid #6666cc;'
           : 'background:#111128;color:#6666aa;border:1px solid #2a2a44;',
      ].join(';');
    };
    renderSndBtn();
    sndBtn.addEventListener('click', () => { setSfxMuted(!isSfxMuted()); renderSndBtn(); });
    sndRow.appendChild(sndLabel);
    sndRow.appendChild(sndBtn);

    dialog.appendChild(title);
    dialog.appendChild(body);
    dialog.appendChild(racerSection);
    dialog.appendChild(sndRow);
    dialog.appendChild(makeBtn('Continue', '#66ff99', () => this.resumeGame()));
    dialog.appendChild(makeBtn('Restart',  '#ffcc44', () => this.clearPauseAndGo(() => this.scene.start('Game', { track: this.trackEntry, returnTab: this.returnTab }))));
    dialog.appendChild(makeBtn('Exit',     '#ff6666', () => this.clearPauseAndGo(() => this.exitToMenu())));

    overlay.appendChild(dialog);
    return overlay;
  }

  override update() { /* driven by events */ }
}
