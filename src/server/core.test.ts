import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type BanRequest,
  type Config,
  DEFAULT_CONFIG,
  type Deps,
  durationError,
  type Karma,
  type ModActionDeps,
  parseConfig,
  processComment,
  processCrowdControlCommand,
  processCrowdControlRemoval,
  CROWD_CONTROL_DAYS,
  CROWD_CONTROL_REPLY,
  processCommentDelete,
  processGifComment,
  processModAction,
  type Store,
  thresholdError,
  wholeNumberError,
  wordsWithGif,
} from './core.ts';

const EVENT = { commentId: 't1_abc', authorName: 'SomeUser', subredditName: 'testsub' };

/** An in-memory stand-in for the app's storage. */
function memoryStore(): Store & { data: Map<string, string>; ttls: Map<string, number> } {
  const data = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    data,
    ttls,
    get: async (key) => data.get(key),
    set: async (key, value, ttlDays) => {
      data.set(key, value);
      ttls.set(key, ttlDays);
    },
    del: async (key) => void data.delete(key),
  };
}

/** A fake Reddit that records what Crowd Boot did. */
function fake(karma: Karma, overrides: Partial<Config> = {}, extra: Partial<Deps> = {}) {
  const removed: string[] = [];
  const filtered: string[] = [];
  const reported: string[] = [];
  const crowdControlled: string[] = [];
  const replies: string[] = [];
  const pins: string[] = [];
  const bans: BanRequest[] = [];
  const logs: string[] = [];
  const store = memoryStore();
  /** Reddit's mod notes, each written as "username: text". */
  const notes: string[] = [];
  const notesOn = (user: string): string[] =>
    notes
      .filter((entry) => entry.toLowerCase().startsWith(`${user.toLowerCase()}: `))
      .map((entry) => entry.slice(user.length + 2));
  /** A clock the test controls. */
  let time = START;
  const wait = (ms: number) => void (time += ms);
  /** Simulates a moderator (or the app itself) doing something in the subreddit. */
  const writeNote: ModActionDeps['addModNote'] = async (_sub, user, note) => void notes.push(`${user}: ${note}`);
  const modAction = (
    action: string,
    moderatorName: string,
    target: { user?: string; comment?: string },
    broken: Partial<ModActionDeps> = {}
  ) =>
    processModAction(
      {
        action,
        moderatorName,
        subredditName: 'testsub',
        targetUserName: target.user ?? '',
        targetCommentId: target.comment ?? '',
      },
      { ...deps, ...broken }
    );
  const deps: Deps = {
    store,
    // Most tests are about Remove mode; the Filter tests ask for it by name.
    getConfig: async () => ({ ...DEFAULT_CONFIG, commentAction: 'remove', ...overrides }),
    getModNotes: async (_sub, user) => notesOn(user),
    addModNote: writeNote,
    getKarma: async () => karma,
    isModerator: async () => false,
    isApproved: async () => false,
    filterComment: async (id) => void filtered.push(id),
    reportComment: async (id) => void reported.push(id),
    removeComment: async (id) => void removed.push(id),
    commentState: async () => ({ hidden: false, reportReasons: [] }),
    banUser: async (request) => void bans.push(request),
    strictCrowdControl: async (postId) => void crowdControlled.push(postId),
    collapsedByCrowdControl: async () => false,
    caughtByCrowdControl: async () => [],
    replyToComment: async (commentId, text) => void replies.push(`${commentId}: ${text}`),
    pinOnPost: async (postId, text) => void pins.push(`${postId}: ${text}`),
    appUsername: 'crowd-boot',
    now: () => time,
    log: (message) => void logs.push(message),
    ...extra,
  };
  return { deps, removed, filtered, reported, crowdControlled, replies, pins, bans, logs, store, notes, modAction, wait };
}

const START = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

const NEXT_EVENT = { ...EVENT, commentId: 't1_next' };

test('after a moderator unbans a user Crowd Boot banned, it never bans them again', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  assert.equal(f.bans.length, 1);

  assert.equal(await f.modAction('unbanuser', 'HumanMod', { user: 'someuser' }), 'keep unbanned');
  assert.match(f.notes.join('\n'), /SomeUser|someuser/);
  assert.match(f.notes.join('\n'), /no longer ban this user: unbanned by u\/HumanMod/);

  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.equal(outcome.banned, false);
  assert.equal(f.bans.length, 1, 'no second ban');
  assert.equal(outcome.removed, true, 'comments are still removed: that is a separate override');
});

test('after a moderator approves a comment Crowd Boot removed, it stops removing that user', async () => {
  const f = fake({ fromComments: -5 });
  await processComment(EVENT, f.deps);
  assert.deepEqual(f.removed, ['t1_abc']);

  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), 'keep comments');

  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.equal(outcome.skipped, 'moderator override');
  assert.deepEqual(f.removed, ['t1_abc'], 'no second removal');
});

test('a user with both overrides is left alone completely', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' });
  await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' });

  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned, outcome.skipped], [false, false, 'moderator override']);
});

test('unrelated moderator actions change nothing', async () => {
  const f = fake({ fromComments: -99 });

  // Unbanning someone Crowd Boot never banned, approving a comment it never removed.
  assert.equal(await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' }), undefined);
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_other' }), undefined);
  assert.equal(f.store.data.size, 0);

  await processComment(EVENT, f.deps);
  // The app's own actions and other action types are ignored.
  assert.equal(await f.modAction('unbanuser', 'crowd-boot', { user: 'SomeUser' }), undefined);
  assert.equal(await f.modAction('approvecomment', 'Crowd-Boot', { comment: 't1_abc' }), undefined);
  assert.equal(await f.modAction('removecomment', 'HumanMod', { comment: 't1_abc' }), undefined);
  // AutoModerator and Reddit are not people, so their approvals are not overrides.
  assert.equal(await f.modAction('approvecomment', 'AutoModerator', { comment: 't1_abc' }), undefined);
  assert.equal(await f.modAction('unbanuser', 'reddit', { user: 'SomeUser' }), undefined);
  assert.deepEqual(f.notes, []);

  f.wait(HOUR);
  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
});

test('the only things stored are short-lived records of its own actions, never karma', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  assert.deepEqual([...f.store.data.entries()].sort(), [
    ['banned:someuser', String(START)],
    ['removed:t1_abc', 'SomeUser'],
  ]);
  assert.deepEqual([...f.store.ttls.values()], [30, 30], 'every record expires within 30 days');

  // Once a moderator reverses them, the override lives in Reddit's mod notes and
  // nothing about the user is left in the app's storage.
  await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' });
  await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' });
  assert.equal(f.store.data.size, 0);
  assert.equal(f.notes.length, 2);
});

test('a moderator can write the override note by hand, and deleting it ends the override', async () => {
  const f = fake({ fromComments: -99 });
  f.notes.push('someuser:   crowd boot will no longer ban this user (appeal accepted)');
  const spared = await processComment(EVENT, f.deps);
  assert.deepEqual([spared.removed, spared.banned], [true, false]);

  f.notes.length = 0;
  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
});

test('notes about other things, or other users, are not overrides', async () => {
  const f = fake({ fromComments: -99 });
  f.notes.push('SomeUser: Warned for rule 2. Crowd Boot will no longer ban this user is not how this starts');
  f.notes.push('OtherUser: Crowd Boot will no longer ban this user: unbanned by u/HumanMod.');
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
});

test('if the mod notes cannot be read, nothing is done', async () => {
  const f = fake({ fromComments: -99 }, {}, {
    getModNotes: async () => {
      throw new Error('reddit is down');
    },
  });
  await assert.rejects(processComment(EVENT, f.deps), /reddit is down/);
  assert.deepEqual([f.removed, f.bans], [[], []]);
});

test('if the override note cannot be written, the reversal can still be recognised later', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  const down = async () => {
    throw new Error('reddit is down');
  };
  await assert.rejects(f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' }, { addModNote: down }));
  assert.ok(f.store.data.has('banned:someuser'), 'the record of the ban is kept');
  assert.equal(await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' }), 'keep unbanned');
});

test('approving several removed comments leaves one note, so deleting it ends the override', async () => {
  const f = fake({ fromComments: -5 });
  const ids = ['t1_one', 't1_two', 't1_three'];
  for (const commentId of ids) await processComment({ ...EVENT, commentId }, f.deps);
  assert.deepEqual(f.removed, ids);

  for (const comment of ids) {
    assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment }), 'keep comments');
  }
  assert.equal(f.notes.length, 1);
  assert.equal(f.store.data.size, 0, 'every removal record is cleared');

  f.notes.length = 0;
  const outcome = await processComment(NEXT_EVENT, f.deps);
  assert.equal(outcome.removed, true);
});

test('an unban adds its own note even when a removal override already exists', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' });
  await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' });
  assert.equal(f.notes.length, 2);
});

test('the override note is still written when the existing notes cannot be read', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  const down = async () => {
    throw new Error('reddit is down');
  };
  assert.equal(
    await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' }, { getModNotes: down }),
    'keep unbanned'
  );
  assert.equal(f.notes.length, 1);
});

test('a hand-typed override counts despite curly apostrophes, capitals and extra spaces', async () => {
  const f = fake({ fromComments: -5 });
  f.notes.push('SomeUser:  CROWD BOOT  will no longer remove this user’s comments');
  const outcome = await processComment(EVENT, f.deps);
  assert.equal(outcome.skipped, 'moderator override');
});

test('a second comment moments after a ban is removed but does not ban again', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);

  f.wait(5_000);
  const second = await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual([second.removed, second.banned], [true, false]);
  assert.equal(f.bans.length, 1, 'one ban, one ban message');

  // Much later (for example after a temporary ban ran out) the user can be banned again.
  f.wait(HOUR);
  const later = await processComment({ ...EVENT, commentId: 't1_later' }, f.deps);
  assert.equal(later.banned, true);
  assert.equal(f.bans.length, 2);
});

test('a ban recorded by an older version does not block a new ban', async () => {
  const f = fake({ fromComments: -99 });
  f.store.data.set('banned:someuser', '1');
  const outcome = await processComment(EVENT, f.deps);
  assert.equal(outcome.banned, true);
});

test('an over-long ban message is cut to what Reddit accepts', async () => {
  const f = fake({ fromComments: -99 }, { banMessage: 'x'.repeat(5000) });
  await processComment(EVENT, f.deps);
  assert.equal(f.bans[0]!.message.length, 1000);
});

test('unknown placeholders in the ban message are left as written', async () => {
  const f = fake({ fromComments: -99 }, { banMessage: '{username} {toString} {nope}' });
  await processComment(EVENT, f.deps);
  assert.equal(f.bans[0]!.message, 'SomeUser {toString} {nope}');
});

test('a storage failure never blocks or undoes an action', async () => {
  const broken: Store = {
    get: async () => undefined,
    set: async () => {
      throw new Error('storage down');
    },
    del: async () => {},
  };
  const f = fake({ fromComments: -99 }, {}, { store: broken });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
  assert.match(f.logs.join('\n'), /could not record/);
});

test('a user Reddit has no karma on record for is treated as 0 and left alone', async () => {
  const f = fake({}, {}, { getKarma: async () => undefined });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.karma, outcome.removed, outcome.banned], [0, false, false]);
  assert.deepEqual(f.logs, [], 'nothing is logged when nothing is done');
});

test('a ban also removes the comment when the checkpoints are the wrong way round', async () => {
  const inverted = { removeBelow: -10, banBelow: -5 };
  const f = fake({ fromComments: -7 }, inverted);
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);

  // Once a moderator has unbanned them, -7 is above the removal checkpoint again.
  await f.modAction('unbanuser', 'HumanMod', { user: 'SomeUser' });
  const next = await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual([next.removed, next.banned, next.skipped], [false, false, 'moderator override']);
});

test('the record of a ban lapses with a short ban, and never outlives 30 days', async () => {
  const short = fake({ fromComments: -99 }, { banDurationDays: 7 });
  await processComment(EVENT, short.deps);
  assert.equal(short.store.ttls.get('banned:someuser'), 7);

  const long = fake({ fromComments: -99 }, { banDurationDays: 90 });
  await processComment(EVENT, long.deps);
  assert.equal(long.store.ttls.get('banned:someuser'), 30);

  const permanent = fake({ fromComments: -99 });
  await processComment(EVENT, permanent.deps);
  assert.equal(permanent.store.ttls.get('banned:someuser'), 30);
  assert.equal(permanent.store.ttls.get('removed:t1_abc'), 30);
});

test('leaves users with zero or positive karma alone', async () => {
  for (const karma of [{}, { fromComments: 0 }, { fromComments: 5, fromPosts: -2 }]) {
    const f = fake(karma);
    const outcome = await processComment(EVENT, f.deps);
    assert.deepEqual([outcome.removed, outcome.banned], [false, false]);
    assert.deepEqual([f.removed, f.bans], [[], []]);
  }
});

test('removes the comment but does not ban between the two thresholds', async () => {
  for (const fromComments of [-1, -10]) {
    const f = fake({ fromComments });
    const outcome = await processComment(EVENT, f.deps);
    assert.deepEqual([outcome.removed, outcome.banned], [true, false]);
    assert.deepEqual(f.removed, ['t1_abc']);
    assert.deepEqual(f.bans, []);
  }
});

test('removes and bans below the ban threshold', async () => {
  const f = fake({ fromComments: -8, fromPosts: -3 });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.karma, outcome.removed, outcome.banned], [-11, true, true]);
  assert.equal(f.bans.length, 1);
  const ban = f.bans[0]!;
  assert.equal(ban.username, 'SomeUser');
  assert.equal(ban.subredditName, 'testsub');
  assert.equal(ban.context, 't1_abc');
  assert.equal(ban.duration, undefined, 'default ban is permanent');
  assert.match(ban.message, /u\/SomeUser.*r\/testsub.*-11.*-10/s);
  assert.ok(ban.reason.length <= 100 && ban.note.length <= 300);
});

test('"comments only" ignores post karma', async () => {
  const f = fake({ fromComments: 2, fromPosts: -50 }, { karmaSource: 'comments' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.karma, outcome.removed, outcome.banned], [2, false, false]);
});

test('temporary bans pass the duration through', async () => {
  const f = fake({ fromComments: -99 }, { banDurationDays: 7 });
  await processComment(EVENT, f.deps);
  assert.equal(f.bans[0]?.duration, 7);
});

test('each action can be switched off', async () => {
  const noBan = fake({ fromComments: -99 }, { banEnabled: false });
  await processComment(EVENT, noBan.deps);
  assert.deepEqual([noBan.removed.length, noBan.bans.length], [1, 0]);

  const noRemove = fake({ fromComments: -99 }, { commentAction: 'none' });
  await processComment(EVENT, noRemove.deps);
  assert.deepEqual([noRemove.removed.length, noRemove.bans.length], [0, 1]);
});

test('the default ban message points the user to the moderators', async () => {
  const f = fake({ fromComments: -99 });
  await processComment(EVENT, f.deps);
  assert.match(f.bans[0]!.message, /please contact the moderators of this subreddit\.$/);
});

test('never acts on moderators, approved users, exempt users or bots', async () => {
  const cases: [string, ReturnType<typeof fake>, typeof EVENT][] = [
    ['moderator', fake({ fromComments: -99 }, {}, { isModerator: async () => true }), EVENT],
    ['approved user', fake({ fromComments: -99 }, {}, { isApproved: async () => true }), EVENT],
    ['exempt user', fake({ fromComments: -99 }, { exemptUsers: new Set(['someuser']) }), EVENT],
    ['system account', fake({ fromComments: -99 }), { ...EVENT, authorName: 'AutoModerator' }],
    ['system account', fake({ fromComments: -99 }), { ...EVENT, authorName: 'crowd-boot' }],
  ];
  for (const [reason, f, event] of cases) {
    const outcome = await processComment(event, f.deps);
    assert.equal(outcome.skipped, reason);
    assert.deepEqual([f.removed, f.bans], [[], []]);
  }
});

test('approved users are not exempt when that setting is off', async () => {
  const f = fake({ fromComments: -99 }, { exemptApproved: false }, { isApproved: async () => true });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
});

test('a failed removal does not stop the ban, and vice versa', async () => {
  const boom = async () => {
    throw new Error('reddit is down');
  };
  const a = fake({ fromComments: -99 }, {}, { removeComment: boom });
  const outcomeA = await processComment(EVENT, a.deps);
  assert.deepEqual([outcomeA.removed, outcomeA.banned], [false, true]);

  const b = fake({ fromComments: -99 }, {}, { banUser: boom });
  const outcomeB = await processComment(EVENT, b.deps);
  assert.deepEqual([outcomeB.removed, outcomeB.banned], [true, false]);
  assert.match(b.logs.join('\n'), /FAILED to ban/);
});

test('parseConfig applies defaults and caps unsafe values', () => {
  assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);

  const config = parseConfig({
    karmaSource: ['comments'],
    removeBelow: 5,
    banBelow: 20,
    banDurationDays: 5000,
    banMessage: '   ',
    exemptUsers: 'Alice, u/Bob  /u/carol,',
  });
  assert.equal(config.karmaSource, 'comments');
  assert.equal(config.removeBelow, 0, 'positive thresholds are capped at 0');
  assert.equal(config.banBelow, 0);
  assert.equal(config.banDurationDays, 999);
  assert.equal(config.banMessage, DEFAULT_CONFIG.banMessage);
  assert.deepEqual([...config.exemptUsers], ['alice', 'bob', 'carol']);
});

test('settings validators', () => {
  assert.equal(thresholdError(0), undefined);
  assert.equal(thresholdError(-25), undefined);
  assert.ok(thresholdError(1));
  assert.ok(thresholdError(-1.5));
  assert.ok(thresholdError(undefined));
  assert.equal(durationError(0), undefined);
  assert.equal(durationError(999), undefined);
  assert.ok(durationError(-1));
  assert.ok(durationError(1000));
});

test('when the author deletes a removed comment, the record of it is dropped at once', async () => {
  const f = fake({ fromComments: -5 });
  await processComment(EVENT, f.deps);
  assert.ok(f.store.data.has('removed:t1_abc'));

  assert.equal(await processCommentDelete({ commentId: 't1_abc', source: 'USER' }, f.deps), true);
  assert.equal(f.store.data.size, 0);
  // Nothing is left to recognise, so a later approval changes nothing.
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), undefined);
  assert.deepEqual(f.notes, []);
});

test('a comment deletion is recognised however Reddit spells its source', async () => {
  for (const source of ['USER', 'user', 1, '1', 'ADMIN', 2]) {
    const f = fake({ fromComments: -5 });
    await processComment(EVENT, f.deps);
    // The id may arrive with or without its "t1_" prefix.
    assert.equal(await processCommentDelete({ commentId: 'abc', source }, f.deps), true, String(source));
    assert.equal(f.store.data.size, 0, String(source));
  }
});

test("a moderator's removal is not a deletion, so the record is kept", async () => {
  for (const source of ['MODERATOR', 3, 'UNKNOWN_EVENT_SOURCE', 0, undefined]) {
    const f = fake({ fromComments: -5 });
    await processComment(EVENT, f.deps);
    assert.equal(await processCommentDelete({ commentId: 't1_abc', source }, f.deps), false, String(source));
    assert.ok(f.store.data.has('removed:t1_abc'), String(source));
  }
  // The approval that follows a moderator's removal is still recognised.
  const f = fake({ fromComments: -5 });
  await processComment(EVENT, f.deps);
  await processCommentDelete({ commentId: 't1_abc', source: 'MODERATOR' }, f.deps);
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), 'keep comments');
});

test('by default a low-karma comment is reported to the moderators, not hidden', async () => {
  assert.equal(DEFAULT_CONFIG.commentAction, 'report');
  const f = fake({ fromComments: -5 }, { commentAction: DEFAULT_CONFIG.commentAction });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, true, false]);
  assert.deepEqual([f.reported, f.filtered, f.removed], [['t1_abc'], [], []]);
});

test('Filter hides the comment for a moderator to approve or confirm, and stores nothing', async () => {
  const f = fake({ fromComments: -5 }, { commentAction: 'filter' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, false]);
  assert.deepEqual([f.filtered, f.removed], [['t1_abc'], []]);
  assert.match(f.logs.join('\n'), /filtered comment t1_abc/);
  assert.equal(f.store.data.size, 0, 'nothing is stored for a filtered comment');
});

test('approving a filtered comment is an ordinary review of that comment, not an override', async () => {
  const f = fake({ fromComments: -5 }, { commentAction: 'filter' });
  await processComment(EVENT, f.deps);
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), undefined);
  assert.deepEqual(f.notes, []);

  await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual(f.filtered, ['t1_abc', 't1_next'], 'the next comment is held for review as well');
});

test('in Filter mode a ban still happens, and the comment is hidden for review', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'filter' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [true, true]);
  assert.deepEqual([f.filtered, f.removed, f.bans.length], [['t1_abc'], [], 1]);
});

test('if Reddit refuses to filter, the comment is removed instead', async () => {
  const f = fake({ fromComments: -5 }, { commentAction: 'filter' }, {
    filterComment: async () => {
      throw new Error('filter is not available');
    },
  });
  const outcome = await processComment(EVENT, f.deps);
  assert.equal(outcome.removed, true);
  assert.deepEqual(f.removed, ['t1_abc']);
  assert.match(f.logs.join('\n'), /could not filter comment t1_abc.*removing it instead/);
  assert.equal(f.store.data.size, 0);
});

test('"Nothing" leaves comments up but can still ban', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'none' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.banned], [false, true]);
  assert.deepEqual([f.filtered, f.removed], [[], []]);
});

test('the comment choice is read from settings, including the old tick', () => {
  assert.equal(parseConfig({}).commentAction, 'report');
  assert.equal(parseConfig({ commentAction: ['filter'] }).commentAction, 'filter');
  assert.equal(parseConfig({ commentAction: ['remove'] }).commentAction, 'remove');
  assert.equal(parseConfig({ commentAction: 'none' }).commentAction, 'none');
  assert.equal(parseConfig({ commentAction: 'report' }).commentAction, 'report');
  assert.equal(parseConfig({ commentAction: 'something else' }).commentAction, 'report');
  // A subreddit that had unticked "Remove comments" keeps its comments left alone.
  assert.equal(parseConfig({ removeEnabled: false }).commentAction, 'none');
  assert.equal(parseConfig({ removeEnabled: true }).commentAction, 'report');
  assert.equal(parseConfig({ removeEnabled: false, commentAction: 'remove' }).commentAction, 'remove');
});

test('Report leaves the comment up and flags it for the moderators', async () => {
  const f = fake({ fromComments: -5 }, { commentAction: 'report' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, true, false]);
  assert.deepEqual([f.reported, f.filtered, f.removed], [['t1_abc'], [], []]);
  assert.match(f.logs.join(' '), /reported comment t1_abc/);
  assert.equal(f.store.data.size, 0, 'nothing is stored for a reported comment');

  // Approving it in the queue is an ordinary review: the next comment is reported too.
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), undefined);
  await processComment(NEXT_EVENT, f.deps);
  assert.deepEqual(f.reported, ['t1_abc', 't1_next']);
  assert.deepEqual(f.notes, []);
});

test('in Report mode a ban still happens, and the comment is flagged, not hidden', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'report' });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, true, true]);
  assert.deepEqual([f.reported, f.removed, f.bans.length], [['t1_abc'], [], 1]);
});

test('a failed report is logged and does not stop the ban', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'report' }, {
    reportComment: async () => {
      throw new Error('reddit is down');
    },
  });
  const outcome = await processComment(EVENT, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, false, true]);
  assert.match(f.logs.join(' '), /FAILED to report comment t1_abc/);
});

test('an override note stops filtering and reporting as well as removing', async () => {
  for (const commentAction of ['filter', 'report', 'remove'] as const) {
    const f = fake({ fromComments: -5 }, { commentAction });
    f.notes.push("SomeUser: Crowd Boot will no longer remove this user's comments");
    const outcome = await processComment(EVENT, f.deps);
    assert.equal(outcome.skipped, 'moderator override', commentAction);
    assert.deepEqual([f.filtered, f.reported, f.removed], [[], [], []], commentAction);
  }
});

test('an edited comment is dealt with like a new one, but an edit never bans', async () => {
  for (const commentAction of ['report', 'filter', 'remove'] as const) {
    const f = fake({ fromComments: -99 }, { commentAction });
    const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
    assert.equal(outcome.banned, false, commentAction);
    assert.deepEqual(f.bans, [], commentAction);
    assert.equal([...f.reported, ...f.filtered, ...f.removed].join(), 't1_abc', commentAction);
    assert.equal(f.store.data.has('banned:someuser'), false, commentAction);
  }
});

test('an edit by someone at or above the comment checkpoint is left alone', async () => {
  const f = fake({ fromComments: 3 }, { commentAction: 'report' });
  const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, false, false]);
  assert.deepEqual(f.logs, []);
});

test('with comments left alone, an edit does nothing at all', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'none' });
  const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
  assert.deepEqual([outcome.removed, outcome.reported, outcome.banned], [false, false, false]);
  assert.deepEqual(f.bans, []);
});

test('an edit of a comment that is already hidden is left alone', async () => {
  for (const commentAction of ['report', 'filter', 'remove'] as const) {
    const f = fake({ fromComments: -99 }, { commentAction }, {
      commentState: async () => ({ hidden: true, reportReasons: [] }),
    });
    const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
    assert.equal(outcome.skipped, 'already dealt with', commentAction);
    assert.deepEqual([f.reported, f.filtered, f.removed, f.logs], [[], [], [], []], commentAction);
  }
});

test("an edit of a comment that still carries Crowd Boot's report is not reported again", async () => {
  const pending = { hidden: false, reportReasons: ['Crowd Boot: subreddit karma -5 is below 0'] };
  const f = fake({ fromComments: -5 }, { commentAction: 'report' }, { commentState: async () => pending });
  const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
  assert.equal(outcome.skipped, 'already dealt with');
  assert.deepEqual(f.reported, []);
});

test("someone else's report does not stop an edit being dealt with", async () => {
  const other = { hidden: false, reportReasons: ['Rule 2: be civil'] };
  const f = fake({ fromComments: -5 }, { commentAction: 'report' }, { commentState: async () => other });
  const outcome = await processComment({ ...EVENT, edited: true }, f.deps);
  assert.equal(outcome.reported, true);
});

test('a new comment is dealt with without looking at its state first', async () => {
  const f = fake({ fromComments: -5 }, { commentAction: 'report' }, {
    commentState: async () => {
      throw new Error('should not be asked');
    },
  });
  const outcome = await processComment(EVENT, f.deps);
  assert.equal(outcome.reported, true);
});

const COMMAND = { postId: 't3_post', commentId: 't1_command', commentBody: '!crowdcontrol', commentAuthorId: 't2_op', postAuthorId: 't2_op' };

test("the post's author can set its Crowd Control to Strict with !crowdcontrol", async () => {
  const f = fake({});
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.deepEqual(f.crowdControlled, ['t3_post']);
  assert.match(f.logs.join(' '), /set its Crowd Control to Strict/);
  assert.deepEqual(f.replies, [`t1_command: ${CROWD_CONTROL_REPLY}`]);
  assert.deepEqual(f.pins, [], 'pinning is a choice, not the default');
});

test('the reply says Crowd Control is on, without the contact-the-moderators line', () => {
  assert.match(CROWD_CONTROL_REPLY, /Crowd Control is now on/);
  assert.match(CROWD_CONTROL_REPLY, /will be removed\.$/);
  assert.doesNotMatch(CROWD_CONTROL_REPLY, /collapsed/);
  assert.doesNotMatch(CROWD_CONTROL_REPLY, /moderator/i);
});

test('if the reply fails, Crowd Control is still on', async () => {
  const f = fake({}, {}, {
    replyToComment: async () => {
      throw new Error('reddit is down');
    },
  });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.deepEqual(f.crowdControlled, ['t3_post']);
  assert.match(f.logs.join(' '), /could not reply to t1_command/);
});

test('!crowdcontrol from anyone but the post author is ignored', async () => {
  const f = fake({});
  assert.equal(await processCrowdControlCommand({ ...COMMAND, commentAuthorId: 't2_someone' }, f.deps), false);
  assert.equal(await processCrowdControlCommand({ ...COMMAND, commentAuthorId: '', postAuthorId: '' }, f.deps), false);
  assert.deepEqual([f.crowdControlled, f.replies, f.logs], [[], [], []]);
});

test('the command must be the whole comment, in any capitals', async () => {
  const f = fake({});
  assert.equal(await processCrowdControlCommand({ ...COMMAND, commentBody: '  !CrowdControl\n' }, f.deps), true);
  for (const commentBody of ['please use !crowdcontrol', '!crowdcontrol now', 'crowdcontrol', '']) {
    assert.equal(await processCrowdControlCommand({ ...COMMAND, commentBody }, f.deps), false, commentBody);
  }
  assert.deepEqual(f.crowdControlled, ['t3_post']);
});

test('account IDs match with or without their t2_ prefix', async () => {
  const f = fake({});
  assert.equal(await processCrowdControlCommand({ ...COMMAND, commentAuthorId: 'op' }, f.deps), true);
});

test('!crowdcontrol does nothing when the setting is off', async () => {
  const f = fake({}, { crowdControlCommand: false });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), false);
  assert.deepEqual(f.crowdControlled, []);
});

test('a failure to set Crowd Control is logged', async () => {
  const f = fake({}, {}, {
    strictCrowdControl: async () => {
      throw new Error('reddit is down');
    },
  });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), false);
  assert.match(f.logs.join(' '), /FAILED to set Crowd Control on post t3_post/);
  assert.deepEqual(f.replies, [], 'no reply when it did not work');
});

test('the !crowdcontrol setting is read from settings and on by default', () => {
  assert.equal(parseConfig({}).crowdControlCommand, true);
  assert.equal(parseConfig({ crowdControlCommand: false }).crowdControlCommand, false);
});

const CAUGHT = { postId: 't3_post', commentId: 't1_caught', authorName: 'SomeUser' };
const collapsed = { collapsedByCrowdControl: async () => true };

test('!crowdcontrol remembers the post, by its ID only, while it can still get comments', async () => {
  const f = fake({});
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.deepEqual([...f.store.data.entries()], [['crowdcontrol:t3_post', '1']]);
  assert.equal(f.store.ttls.get('crowdcontrol:t3_post'), CROWD_CONTROL_DAYS);
});

test('on a !crowdcontrol post, a comment Crowd Control collapses is removed', async () => {
  const f = fake({}, {}, collapsed);
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), true);
  assert.deepEqual(f.removed, ['t1_caught']);
  assert.match(f.logs.join(' '), /removed comment t1_caught, caught by Crowd Control/);
  // Not a karma removal, so approving it is an ordinary review, not an override.
  assert.equal(f.store.data.has('removed:t1_caught'), false);
});

test('a comment Crowd Control lets through is left alone', async () => {
  const f = fake({});
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), false);
  assert.deepEqual(f.removed, []);
});

test('posts that never used !crowdcontrol are not touched, nor looked up', async () => {
  const f = fake({}, {}, {
    collapsedByCrowdControl: async () => {
      throw new Error('should not be asked');
    },
  });
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), false);
  assert.deepEqual(f.removed, []);
});

test('with the command switched off, Crowd Control comments are only collapsed', async () => {
  const f = fake({}, { crowdControlCommand: false }, collapsed);
  f.store.data.set('crowdcontrol:t3_post', '1');
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), false);
  assert.deepEqual(f.removed, []);
});

test('a comment already removed for Crowd Control is not reported again, but can still ban', async () => {
  const f = fake({ fromComments: -99 }, { commentAction: 'report' });
  const outcome = await processComment({ ...EVENT, alreadyRemoved: true }, f.deps);
  assert.deepEqual([outcome.reported, outcome.removed, outcome.banned], [false, false, true]);
  assert.deepEqual([f.reported, f.filtered, f.removed], [[], [], []]);
});

const already = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ commentId: `t1_old${i}`, authorName: `User${i}` }));

test('!crowdcontrol also removes caught comments that were already on the post', async () => {
  const f = fake({}, {}, { caughtByCrowdControl: async () => already(23) });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.deepEqual(f.removed, already(23).map((c) => c.commentId));
  assert.equal(f.replies.length, 1);
  assert.deepEqual([...f.store.data.keys()], ['crowdcontrol:t3_post'], 'nothing is stored about the authors');
});

test('someone other than the author cannot clear the comments on a post', async () => {
  const f = fake({}, {}, { caughtByCrowdControl: async () => already(3) });
  await processCrowdControlCommand({ ...COMMAND, commentAuthorId: 't2_someone' }, f.deps);
  assert.deepEqual(f.removed, []);
});

test('users on the exempt list are never removed for Crowd Control', async () => {
  const exempt = { exemptUsers: new Set(['user1', 'someuser']) };
  const f = fake({}, exempt, { ...collapsed, caughtByCrowdControl: async () => already(3) });
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.deepEqual(f.removed, ['t1_old0', 't1_old2']);
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), false);
});

test('one comment that cannot be removed does not stop the others', async () => {
  const removed: string[] = [];
  const f = fake({}, {}, {
    caughtByCrowdControl: async () => already(3),
    removeComment: async (id) => {
      if (id === 't1_old1') throw new Error('reddit is down');
      removed.push(id);
    },
  });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.deepEqual(removed, ['t1_old0', 't1_old2']);
  assert.match(f.logs.join(' '), /FAILED to remove comment t1_old1/);
});

test('if the thread cannot be read, Crowd Control is still on for new comments', async () => {
  const f = fake({}, {}, {
    ...collapsed,
    caughtByCrowdControl: async () => {
      throw new Error('reddit is down');
    },
  });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.match(f.logs.join(' '), /could not check the comments already on post t3_post/);
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), true);
});

const GIPHY = '![gif](giphy|l0HlBO7eyXzSZkJri)';

test('words next to a GIF are counted, and a comment without a GIF is not a GIF comment', () => {
  const cases: [string, number | undefined][] = [
    [GIPHY, 0],
    ['![gif](giphy|abc123|downsized)', 0],
    ['![gif](k2v9x1uploaded)', 0],
    [`${GIPHY}\n\n${GIPHY}`, 0],
    [`lol ${GIPHY}`, 1],
    [`you don't know anything\n\n${GIPHY}`, 4],
    [`😂😂 !!! ... ${GIPHY} &nbsp; &#x200B;`, 0],
    [`> a long quote from someone else\n\n${GIPHY}`, 0],
    [`&gt; a long quote from someone else\n\n${GIPHY} ok`, 1],
    [`>!hidden words!< ${GIPHY}`, 2],
    [`你真的很笨 ${GIPHY}`, 4],
    ['https://giphy.com/gifs/some-long-name-abc', 0],
    ['https://tenor.com/view/some-long-name-gif-123', 0],
    ['[haha](https://media.tenor.com/abc/x.gif)', 1],
    ['https://i.redd.it/abc.gif', 0],
    ['https://preview.redd.it/abc.gif?width=320&format=mp4&s=1f', 0],
    ['https://i.imgur.com/abc.gifv', 0],
    [`${GIPHY} https://example.com/a/long/address`, 1],
    [`${GIPHY} [read this](https://example.com/a/long/address)`, 2],
    ['hello there', undefined],
    ['', undefined],
    ['that gif was funny', undefined],
    ['![img](abc123)', undefined],
    ['![img](emote|t5_2th52|4271)', undefined],
    ['![gif](emote|free_emotes_pack|joy)', undefined],
    ['https://example.com/about.gifts', undefined],
    [`> ${GIPHY}\n\nnot funny`, undefined],
  ];
  for (const [body, words] of cases) assert.equal(wordsWithGif(body), words, body);
});

const GIF_EVENT = { ...EVENT, commentBody: GIPHY };

const LOW = { fromComments: -3 };

test('GIF comments are left alone unless a moderator turns the setting on', async () => {
  assert.equal(DEFAULT_CONFIG.gifMinWords, 0);
  const f = fake(LOW);
  assert.equal(await processGifComment(GIF_EVENT, f.deps), false);
  assert.deepEqual([f.removed, f.logs], [[], []]);
});

test('"GIF only" removes a low-karma GIF with no words, and stores nothing', async () => {
  const f = fake(LOW, { gifMinWords: 1 });
  assert.equal(await processGifComment(GIF_EVENT, f.deps), true);
  assert.deepEqual([f.removed, f.bans, f.store.data.size], [['t1_abc'], [], 0]);
  assert.match(f.logs.join(' '), /removed comment t1_abc by u\/SomeUser: GIF with no words, subreddit karma -3 is below 0/);

  assert.equal(await processGifComment({ ...GIF_EVENT, commentBody: `lol ${GIPHY}` }, f.deps), false);
  // Approving it is an ordinary review, not an override.
  assert.equal(await f.modAction('approvecomment', 'HumanMod', { comment: 't1_abc' }), undefined);
  assert.deepEqual(f.notes, []);
});

test('the word limit removes a GIF with fewer words, and keeps one that reaches it', async () => {
  const f = fake(LOW, { gifMinWords: 5 });
  assert.equal(await processGifComment({ ...GIF_EVENT, commentBody: `one two three four ${GIPHY}` }, f.deps), true);
  assert.equal(await processGifComment({ ...GIF_EVENT, commentBody: `one two three four five ${GIPHY}` }, f.deps), false);
  assert.equal(await processGifComment({ ...GIF_EVENT, commentBody: 'lol' }, f.deps), false, 'no GIF');
  assert.equal(f.removed.length, 1);
});

test('GIFs from moderators, approved users, exempt users, bots and spared users are left alone', async () => {
  const on = { gifMinWords: 1 };
  const spared = fake(LOW, on);
  spared.notes.push("SomeUser: Crowd Boot will no longer remove this user's comments");
  const cases: [string, ReturnType<typeof fake>, typeof GIF_EVENT][] = [
    ['moderator', fake(LOW, on, { isModerator: async () => true }), GIF_EVENT],
    ['approved', fake(LOW, on, { isApproved: async () => true }), GIF_EVENT],
    ['exempt', fake(LOW, { ...on, exemptUsers: new Set(['someuser']) }), GIF_EVENT],
    ['AutoModerator', fake(LOW, on), { ...GIF_EVENT, authorName: 'AutoModerator' }],
    ['the app', fake(LOW, on), { ...GIF_EVENT, authorName: 'crowd-boot' }],
    ['spared', spared, GIF_EVENT],
  ];
  for (const [who, f, event] of cases) {
    assert.equal(await processGifComment(event, f.deps), false, who);
    assert.deepEqual(f.removed, [], who);
  }
});

test('a comment edited into a GIF is removed, unless it is already hidden', async () => {
  const f = fake(LOW, { gifMinWords: 1 });
  assert.equal(await processGifComment({ ...GIF_EVENT, edited: true }, f.deps), true);
  const hidden = fake(LOW, { gifMinWords: 1 }, { commentState: async () => ({ hidden: true, reportReasons: [] }) });
  assert.equal(await processGifComment({ ...GIF_EVENT, edited: true }, hidden.deps), false);
});

test('a GIF that cannot be removed is logged', async () => {
  const f = fake(LOW, { gifMinWords: 3 }, {
    removeComment: async () => {
      throw new Error('reddit is down');
    },
  });
  assert.equal(await processGifComment(GIF_EVENT, f.deps), false);
  assert.match(f.logs.join(' '), /FAILED to remove comment t1_abc.*fewer than 3 words/);
});

test('the GIF limit is read from settings, and anything unexpected means off', () => {
  assert.equal(parseConfig({ gifMinWords: ['5'] }).gifMinWords, 5);
  assert.equal(parseConfig({ gifMinWords: '1' }).gifMinWords, 1);
  for (const bad of [undefined, [], '', 'lots', '-3']) assert.equal(parseConfig({ gifMinWords: bad }).gifMinWords, 0);
});

test('GIFs are only removed from users below the karma limit, which may be above 0', async () => {
  const cases: [Karma, number, boolean][] = [
    [{ fromComments: -1 }, 0, true],
    [{ fromComments: 0 }, 0, false],
    [{}, 0, false],
    [{ fromComments: 500 }, 0, false],
    [{}, 10, true],
    [{ fromComments: 9 }, 10, true],
    [{ fromComments: 10 }, 10, false],
    [{ fromComments: -4 }, -5, false],
    [{ fromComments: -6 }, -5, true],
    [{ fromComments: -6, fromPosts: 20 }, 0, false],
  ];
  for (const [karma, gifKarmaBelow, expected] of cases) {
    const f = fake(karma, { gifMinWords: 1, gifKarmaBelow });
    const label = `${JSON.stringify(karma)} below ${gifKarmaBelow}`;
    assert.equal(await processGifComment(GIF_EVENT, f.deps), expected, label);
    assert.equal(f.removed.length, expected ? 1 : 0, label);
  }
});

test('someone with no karma on record counts as 0 for GIFs, and "comments only" is respected', async () => {
  const unknown = { getKarma: async () => undefined };
  assert.equal(await processGifComment(GIF_EVENT, fake({}, { gifMinWords: 1 }, unknown).deps), false);
  assert.equal(await processGifComment(GIF_EVENT, fake({}, { gifMinWords: 1, gifKarmaBelow: 1 }, unknown).deps), true);
  const mixed = { fromComments: -6, fromPosts: 20 };
  assert.equal(await processGifComment(GIF_EVENT, fake(mixed, { gifMinWords: 1, karmaSource: 'comments' }).deps), true);
});

test('if the karma cannot be read, the GIF stays up', async () => {
  const f = fake({}, { gifMinWords: 1, gifKarmaBelow: 10 }, {
    getKarma: async () => {
      throw new Error('reddit is down');
    },
  });
  await assert.rejects(processGifComment(GIF_EVENT, f.deps), /reddit is down/);
  assert.deepEqual(f.removed, []);
});

test('the GIF karma limit is read from settings and starts at 0', () => {
  assert.equal(parseConfig({}).gifKarmaBelow, 0);
  assert.equal(parseConfig({ gifKarmaBelow: 25 }).gifKarmaBelow, 25);
  assert.equal(parseConfig({ gifKarmaBelow: -5 }).gifKarmaBelow, -5);
  assert.equal(wholeNumberError(25), undefined);
  assert.equal(wholeNumberError(-5), undefined);
  assert.ok(wholeNumberError(1.5));
  assert.ok(wholeNumberError(undefined));
});

const PIN = { crowdControlReply: 'pinned' } as const;

test('the !crowdcontrol confirmation can be pinned to the post instead of a reply', async () => {
  const f = fake({}, PIN, { ...collapsed, caughtByCrowdControl: async () => already(2) });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.deepEqual(f.pins, [`t3_post: ${CROWD_CONTROL_REPLY}`]);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.removed, ['t1_old0', 't1_old1'], 'caught comments are still removed');
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), true, 'new ones too');
  assert.equal(f.store.ttls.get('crowdcontrol:t3_post'), CROWD_CONTROL_DAYS);
});

test('using !crowdcontrol again does not pin a second comment, but still clears caught comments', async () => {
  const f = fake({}, PIN, { caughtByCrowdControl: async () => already(1) });
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.equal(await processCrowdControlCommand({ ...COMMAND, commentId: 't1_again' }, f.deps), true);
  assert.equal(f.pins.length, 1);
  assert.deepEqual(f.removed, ['t1_old0', 't1_old0']);
  await processCrowdControlCommand({ ...COMMAND, postId: 't3_other' }, f.deps);
  assert.equal(f.pins.length, 2, 'another post gets its own');
});

test('a post that got a reply before the choice was changed can still get a pinned comment', async () => {
  const f = fake({}, PIN);
  f.store.data.set('crowdcontrol:t3_post', '1');
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.equal(f.pins.length, 1);
});

test('if the pinned comment fails, Crowd Control is still on and the next try pins it', async () => {
  let down = true;
  const pinned: string[] = [];
  const f = fake({}, PIN, {
    ...collapsed,
    pinOnPost: async (postId) => {
      if (down) throw new Error('reddit is down');
      pinned.push(postId);
    },
  });
  assert.equal(await processCrowdControlCommand(COMMAND, f.deps), true);
  assert.match(f.logs.join(' '), /could not reply to t1_command/);
  assert.equal(await processCrowdControlRemoval(CAUGHT, f.deps), true);
  down = false;
  await processCrowdControlCommand(COMMAND, f.deps);
  assert.deepEqual(pinned, ['t3_post']);
});

test('the way to confirm !crowdcontrol is read from settings, and is a reply by default', () => {
  assert.equal(parseConfig({}).crowdControlReply, 'comment');
  assert.equal(parseConfig({ crowdControlReply: ['pinned'] }).crowdControlReply, 'pinned');
  assert.equal(parseConfig({ crowdControlReply: 'something else' }).crowdControlReply, 'comment');
});
