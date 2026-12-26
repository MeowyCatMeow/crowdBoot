# Crowd Boot

## Why this exists

Some people only come to a sub to trash talk. They don't insult anyone or break
any rules, so mods can't justify a ban, but the community clearly doesn't want
them around.

Crowd Boot uses subreddit karma as the signal. When the community consistently
downvotes someone, their comments are reported, filtered or removed and,
eventually, they're banned. Disagreement still has room, and the sub avoids
filling up with shit talkers. It's not a hard line drawn by one mod, and people
can earn their karma back by posting.

## How it works

When someone posts or edits a comment, Crowd Boot looks up the karma they have
earned **in your subreddit** (not sitewide) and acts on it.

| Subreddit karma | What happens |
| --- | --- |
| 0 or above | Nothing |
| Below 0 | The comment is reported, filtered or removed |
| Below -10 | The same, and the user is banned |

You can change both numbers. New members start at 0, so they are never affected.

## What happens to the comment

Pick one option in the app's settings:

| Option | The comment | Where moderators find it |
| --- | --- | --- |
| **Report** (default) | Stays up | Mod queue, under Needs Review |
| **Filter** | Hidden until a moderator approves it | Mod queue, under Removed |
| **Remove** | Hidden | Mod queue, under Removed |
| **Nothing** | Stays up | Not listed |

## A last chance before the ban

Between the two numbers a user is not banned, and Crowd Boot never acts on
posts. If the community upvotes their posts, their karma climbs back and their
comments are left alone again. A wider gap between the numbers gives a longer
last chance; the same number for both gives none.

## Moderators have the final say

- **Unban a user Crowd Boot banned** and it never bans them again.
- **Approve a comment Crowd Boot removed** and it stops acting on that user's
  comments. Approving a reported or filtered comment only approves that one.

Each override is saved as a mod note on the user. Delete the note to undo it.

## !crowdcontrol

The author of a post can comment `!crowdcontrol` on it to turn Reddit's Crowd
Control on at its strictest level for that post. Comments it catches are
**removed**, not collapsed, including ones already there: those from new
accounts, people who haven't joined and people with negative karma in your
subreddit. Comments a moderator approved stay up. Only the post's author can use
it; anyone else's `!crowdcontrol` is ignored.

In the settings you can:

- **Turn the command on or off.** It is on by default.
- **Choose how Crowd Boot confirms it worked:** a reply to the author's comment
  (default), or a comment pinned to the top of the post. A post can only have
  one pinned comment, so this unpins any other.

## GIF comments

Some people use GIFs to talk shit without typing a word. Crowd Boot can
**remove** GIF comments that say too little when they come from low-karma users.
Pick a word limit in the settings:

| Option | What gets removed |
| --- | --- |
| **Off** (default) | Nothing |
| **GIF only** | GIFs with no words |
| **Fewer than 3, 5, 10 or 20 words** | GIFs with fewer words than that, or none |

You also set the karma limit. It starts at 0, which means only users with
negative karma. New members start at 0, so a limit above 0, such as 10, includes
them too.

Emoji and quoted text don't count as words. Approving a removed GIF comment only
approves that one.

## Details

- **Karma** is Reddit's own number and only an approximate reflection of votes:
  upvotes and karma don't have a 1:1 relationship. Crowd Boot keeps no score
  of its own.
- **Edits** can get a comment reported, filtered or removed, but never banned.
- **Never touched:** moderators, approved users, anyone on your exempt list,
  and AutoModerator.
- **Memory:** Crowd Boot remembers its own bans and removals for 30 days at
  most. To protect someone it banned longer ago, add them to your exempt list.
