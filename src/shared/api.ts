export type InitResponse = {
  type: "init";
  postId: string;
  count: number;
  username: string;
};

export type IncrementResponse = {
  type: "increment";
  postId: string;
  count: number;
};

export type DecrementResponse = {
  type: "decrement";
  postId: string;
  count: number;
};

export type UploadGhostRequest = {
  trackId: string;
  score: number;
  ghost: string; // serialized GhostData JSON
};

export type UploadGhostResponse = {
  type: "upload_ghost";
  username: string;
  trackId: string;
  score: number;
  rank: number;          // 1-based position on the leaderboard (lower score = better)
  isPB: boolean;         // true if this run improved the personal best
  previousBest?: number; // set when isPB is false — the score that remains as the PB
};

export type LeaderboardEntry = {
  username: string;
  score: number;
};

export type LeaderboardResponse = {
  type: "leaderboard";
  trackId: string;
  entries: LeaderboardEntry[];
  total: number;
  offset: number;
};

export type LeaderboardAroundEntry = {
  username: string;
  score: number;
  rank: number;   // 1-based
  isMe: boolean;
};

export type LeaderboardAroundResponse = {
  type: "leaderboard_around";
  trackId: string;
  username: string;
  myRank: number | null; // null if user has no entry on this board
  total: number;
  entries: LeaderboardAroundEntry[];
};

export type OverallLeaderboardEntry = {
  username: string;
  points: number;
  tracksPlayed: number;
};

export type OverallLeaderboardResponse = {
  type: "overall_leaderboard";
  entries: OverallLeaderboardEntry[];
  page: number;
  pageSize: number;
  total: number;
};

// ── Race ghost composition ────────────────────────────────────────────────────

export type RaceGhostsResponse = {
  type:    'race_ghosts';
  trackId: string;
  ghosts:  string[]; // serialized GhostData, 0–3 entries (human + AI fills)
};

// ── AI ghost ──────────────────────────────────────────────────────────────────

export type AiSkillLevel = 'perfect' | 'skilled' | 'average' | 'rookie';

export type AiGhostRequest = {
  trackId: string;
  skill:   AiSkillLevel;
  ghost:   string; // serialized GhostData JSON
};

export type AiGhostResponse = {
  type:    'ai_ghost';
  trackId: string;
  skill:   AiSkillLevel;
  ghost:   string;
};

// ── Track upload / community ───────────────────────────────────────────────────

export type CommunityTrackMeta = {
  id: string;
  name: string;
  author: string;
  uploadedAt: number; // unix ms
  postUrl?: string;   // reddit.com permalink; undefined for seeded tracks without a post
};

export type UploadTrackRequest = {
  name: string;
  // JSON: { startX, startY, pieces: PlacedPiece[], markers: TrackMarker[] }
  data: string;
  // Opt-in, defaults to false: submit the Reddit post from the uploader's own
  // account (Reddit's "user actions" capability) instead of the app account.
  // Requires the uploader's explicit consent per request — see the checkbox
  // in TrackSelect's draft card.
  postAsUser?: boolean;
};

export type UploadTrackResponse = {
  type: "upload_track";
  id: string;
  author: string;
  uploadedAt: number;
  postUrl: string;     // permalink of the newly created Reddit post
  postAsUser: boolean; // whether the post above was actually submitted as the author
};

export type CommunityTracksResponse = {
  type: "community_tracks";
  tracks: CommunityTrackMeta[];
  total: number;
};

export type CommunityTrackResponse = {
  type: "community_track";
  meta: CommunityTrackMeta;
  data: string; // same format as UploadTrackRequest.data
};

export type TrackStatsResponse = {
  type: "track_stats";
  trackId: string;
  pieceCount: number;
  playerCount: number;
  averageScore: number | null; // null when no one has posted a time yet
  completed: boolean;          // true if the logged-in user has a leaderboard entry
};

// ── Profile stats ──────────────────────────────────────────────────────────────

export type UserStatsCategory = {
  finished: number;    // distinct tracks in this category the user has completed
  rank: number | null; // 1-based placement among players with points in this category; null if the user has none
  points: number;      // total points earned across tracks in this category (same scoring as the overall leaderboard)
};

export type UserStatsResponse = {
  type: "user_stats";
  username: string;
  daily: UserStatsCategory;
  community: UserStatsCategory;
  created: number; // community tracks authored by this user
};

// ── Mine tracks (user's saved drafts) ────────────────────────────────────────

export type MineTrackMeta = {
  id:          string;
  name:        string;
  createdAt:   number;  // unix ms
  verified:    boolean; // user completed the track at least once
  uploadedId?: string;  // community track ID after publishing
};

export type SaveMineTrackRequest = {
  id?:  string; // if set, update existing record; omit to create new
  name: string;
  data: string; // serialized TrackPayload JSON
};

export type SaveMineTrackResponse = {
  type:      'save_mine_track';
  id:        string;
  createdAt: number;
};

export type MineTracksResponse = {
  type:   'mine_tracks';
  tracks: MineTrackMeta[];
};

export type MineTrackResponse = {
  type: 'mine_track';
  meta: MineTrackMeta;
  data: string; // serialized TrackPayload JSON
};

// ── Mod actions ───────────────────────────────────────────────────────────────

export type IsModResponse = {
  type: 'is_mod';
  isMod: boolean;
};

// Dev-subreddit → prod-subreddit data transfer. Used for the one-time launch
// migration (completed 2026-07-15); kept as a standing capability afterward
// rather than removed — see the note on the /api/migration/* routes in api.ts.
export type MigrationCommunityTrack = { id: string; name: string; author: string; uploadedAt: number; data: string };
export type MigrationDraftTrack     = { id: string; name: string; author: string; createdAt: number; verified: boolean; uploadedId?: string; data: string };
export type MigrationGhost          = { trackId: string; username: string; score: number; ghost: string };
export type MigrationAiGhost        = { trackId: string; skill: AiSkillLevel; ghost: string };

export type MigrationExportResponse = {
  type: 'migration_export';
  communityTracks: MigrationCommunityTrack[];
  myDrafts: MigrationDraftTrack[];
  ghosts: MigrationGhost[];
  aiGhosts: MigrationAiGhost[];
};

export type MigrationImportRequest = {
  communityTracks: MigrationCommunityTrack[];
  myDrafts: MigrationDraftTrack[];
};

export type MigrationImportResponse = {
  type: 'migration_import';
  communityCount: number;
  draftCount: number;
};

export type SeedGhostsRequest = {
  ghosts: MigrationGhost[];
};

export type SeedGhostsResponse = {
  type: 'seed_ghosts';
  count: number;
};

export type SeedAiGhostsRequest = {
  ghosts: MigrationAiGhost[];
};

export type SeedAiGhostsResponse = {
  type: 'seed_ai_ghosts';
  count: number;
};

export type DeleteCommunityTrackResponse = {
  type: 'delete_community_track';
  trackId: string;
};

export type DirectDailyRequest = {
  date:   string; // YYYY-MM-DD
  mineId: string; // must belong to the calling mod and be verified
};

export type DirectDailyResponse = {
  type:    'direct_daily';
  trackId: string;
  date:    string;
};

export type DailyScheduleReassignRequest = {
  trackId:   string;
  toDate:    string; // YYYY-MM-DD
  fromDate?: string; // YYYY-MM-DD — set when moving an already-scheduled track
};

export type DailyScheduleReassignResponse = {
  type:    'daily_schedule_reassign';
  trackId: string;
  toDate:  string;
};

export type DailyScheduleRemoveResponse = {
  type: 'daily_schedule_remove';
  date: string;
};

export type DailyTrackEntry = {
  date:    string; // YYYY-MM-DD
  trackId: string;
  name:    string;
  author:  string;
  postUrl?: string;
};

export type DailyTracksResponse = {
  type:    'daily_tracks';
  entries: DailyTrackEntry[];
};

// ── Telemetry ─────────────────────────────────────────────────────────────────

// Fixed vocabulary, validated server-side (see isTelemetryEvent in
// server/core/telemetry.ts) so a compromised/hostile client can't write
// arbitrary field names into the telemetry hashes.
export const TELEMETRY_EVENTS = [
  'app_opened',
  'editor_opened',
  'piece_placed',
  'piece_deleted',
  'draft_saved',
  'ai_verify_pass',
  'ai_verify_fail',
  'track_uploaded',
  'track_uploaded_as_user',
  'race_started',
  'race_finished',
  'race_crashed',
  'leaderboard_viewed',
  'tab_tutorial_viewed',
  'tab_community_viewed',
  'tab_drafts_viewed',
  'tab_daily_viewed',
] as const;

export type TelemetryEvent = typeof TELEMETRY_EVENTS[number];

export type TelemetryEventRequest = {
  event: TelemetryEvent;
};

export type TelemetrySummaryResponse = {
  type:    'telemetry_summary';
  alltime: Partial<Record<TelemetryEvent, number>>;
  today:   Partial<Record<TelemetryEvent, number>>;
  date:    string; // YYYY-MM-DD the "today" bucket corresponds to
};
