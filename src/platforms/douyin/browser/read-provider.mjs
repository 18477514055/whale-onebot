// Read-side provider for the Douyin OneBot service.
//
// The protocol directory (`../protocol/`) is a dispatch layer: it validates, authorizes and
// projects, but ships no real platform backend. This module is that backend, and it is
// deliberately READ-ONLY for now.
//
// Why reads only: our own relay has never been run long enough to know whether Douyin kicks
// an automated session. Writing to an account before that is measured risks the account for
// a result we could not interpret anyway. `session.mjs` is the instrument that produces the
// measurement; until it reports a long healthy stretch, the write actions stay absent from
// the returned provider, so the service reports them as unavailable rather than failing
// halfway through a comment.
//
// Mapping to contract.mjs:
//   get_feed            -> module/feed (recommended) | follow/feed | aweme/post | search/item
//   get_recent_context  -> NOT here. The contract addresses it by user_id/group_id (private or
//                          group conversation), but Douyin comment threads are addressed by
//                          work_id and the IM endpoint family is shape-unverified. Answering
//                          would mean relabelling comments as private messages.
//   resolve_public_work -> NOT here; public-reader/index.mjs already does it anonymously and
//                          a logged-in view must never be used to prove public visibility.
//   get_work_media      -> NOT here; media/ffmpeg.mjs extracts a local authorized file.
//   writes              -> NOT here; see the paragraph above.

import { READ_PATHS } from './page-fetch.mjs';

const FEED_PATH = Object.freeze({
  recommended: '/aweme/v1/web/module/feed/',
  following: '/aweme/v1/web/follow/feed/',
  author: '/aweme/v1/web/aweme/post/',
  topic: '/aweme/v1/web/channel/feed/',
  search: '/aweme/v1/web/search/item/',
});

function failure(code, extra = {}) {
  return Object.assign(new Error(`Douyin provider: ${code}`), { code: `DY_${code}`, ...extra });
}

function assertLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw failure('INVALID_LIMIT');
  return limit;
}

function decimalId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) ? value : null;
}

// Douyin returns `aweme_list` for feeds and `data` for search. Both wrap items that carry an
// `aweme_id`. Tags are whatever the platform labelled the item with; an item with none is
// still a valid item, so it gets an empty array rather than being dropped.
export function feedItems(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const list = Array.isArray(payload.aweme_list) ? payload.aweme_list
    : Array.isArray(payload.data) ? payload.data.map(row => row && row.aweme_info).filter(Boolean)
      : [];
  const items = [];
  for (const row of list) {
    const workId = decimalId(row && (row.aweme_id ?? row.awemeId));
    if (!workId) continue;
    const tags = [];
    for (const tag of Array.isArray(row.text_extra) ? row.text_extra : []) {
      const name = tag && typeof tag.hashtag_name === 'string' ? tag.hashtag_name.trim() : '';
      if (name && name.length <= 100 && !tags.includes(name)) tags.push(name);
      if (tags.length >= 16) break;
    }
    items.push({ work_id: workId, tags });
  }
  return items;
}

/**
 * Build the provider object the service expects.
 *
 * `online` is not a configuration flag: it starts false and only becomes true after a real
 * authenticated read succeeds, so `get_capabilities` cannot advertise actions that have
 * never worked.
 */
export function createReadProvider({ botId, accountId, pageFetch, session } = {}) {
  if (typeof botId !== 'string' || typeof accountId !== 'string') throw failure('INVALID_IDENTITY');
  if (!pageFetch || typeof pageFetch.get !== 'function') throw failure('NO_PAGE_FETCH');

  let online = false;
  let lastError = null;

  async function read(path, query) {
    try {
      const payload = await pageFetch.get(path, query);
      lastError = null;
      return payload;
    } catch (err) {
      lastError = err && err.code ? err.code : 'READ_FAILED';
      if (err && (err.verdict === 'logged_out' || err.verdict === 'challenge')) online = false;
      throw err;
    }
  }

  // Only get_feed is offered. get_recent_context is deliberately absent: the contract
  // addresses it by user_id / group_id (a private or group conversation), while Douyin
  // comment threads are addressed by work_id and the IM endpoint family
  // (im/conversation/*) has never been shape-verified in this project. Smuggling a work_id
  // through the user_id slot would silently relabel comment threads as private messages,
  // and an action that returns something that looks right but is not is worse than an
  // action the service reports as unavailable.
  const actions = {
    async get_feed(params, ctx) {
      const limit = assertLimit(params.limit);
      const path = FEED_PATH[params.source];
      if (!path || !READ_PATHS.includes(path)) throw failure('UNSUPPORTED_SOURCE');
      const query = { count: limit, aid: 6383, device_platform: 'webapp' };
      if (params.source === 'author') {
        const userId = decimalId(params.value);
        if (!userId) throw failure('INVALID_AUTHOR');
        query.sec_user_id = userId;
      } else if (params.source === 'search') {
        if (typeof params.value !== 'string' || !params.value.trim()) throw failure('INVALID_QUERY_TEXT');
        query.keyword = params.value;
      } else if (params.source === 'topic') {
        if (typeof params.value !== 'string' || !params.value.trim()) throw failure('INVALID_QUERY_TEXT');
        query.channel_id = params.value;
      }
      if (ctx && ctx.signal && ctx.signal.aborted) throw failure('CANCELLED');
      const payload = await read(path, query);
      return { items: feedItems(payload).slice(0, limit) };
    },
  };

  return {
    botId,
    accountId,
    simulation: false,
    get online() { return online; },
    get lastError() { return lastError; },
    events: [],
    actions,
    // Called by the host after the session monitor reports a healthy sample. Kept explicit
    // so `online` can never be flipped by configuration alone.
    markOnline() {
      if (session && session.current && session.current.verdict !== 'healthy') return false;
      online = true;
      return true;
    },
    markOffline() { online = false; },
  };
}
