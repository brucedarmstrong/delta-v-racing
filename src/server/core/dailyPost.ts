import { context, redis, reddit } from '@devvit/web/server';

// All schedule/date comparisons in this app use UTC "YYYY-MM-DD" strings
// (the client derives `todayStr` the same way via `Date#toISOString`), so the
// server must compare against the same UTC-normalized "today" or the two
// sides can disagree right around a UTC day boundary.
export function todayDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

// Creates (or, if already created, no-ops) the announcement post for a track
// newly selected as Daily for `date`. Callers are responsible for only
// invoking this once the date has actually arrived — see reassignDailySchedule
// in api.ts (immediate post for today/past dates) and the nightly
// publish-daily-track scheduled task (catches up future-dated picks once
// their date arrives) in triggers.ts. No-ops silently if the track record is
// missing (deleted between scheduling and its date arriving).
export async function publishDailyTrackPost(trackId: string, date: string): Promise<void> {
  const raw = await redis.get(`track:${trackId}`);
  if (!raw) return;
  const { name: trackName, author, postAsUser, postUrl } = JSON.parse(raw) as {
    name: string; author: string; postAsUser?: boolean; postUrl?: string;
  };

  // If the track's own community-upload post was already submitted under the
  // author's account (see the postAsUser opt-in in api.ts's /track route),
  // that post already satisfies "created by the author, not the system" —
  // Reddit doesn't allow editing a post's title after submission, so there's
  // no way to relabel it as "now Daily"; just point daily:post at it instead
  // of minting a second, app-authored post.
  if (postAsUser && postUrl) {
    await redis.hSet('daily:post', { [date]: postUrl });
    return;
  }

  const subreddit = await reddit.getSubredditByName(context.subredditName!);
  const post = await subreddit.submitCustomPost({
    title:    `📅 Daily Track (${date}): ${trackName} — by u/${author}`,
    postData: { trackId, trackName, author },
  });
  await redis.hSet('daily:post', { [date]: `https://www.reddit.com${post.permalink}` });
}
