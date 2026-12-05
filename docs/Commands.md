# Command Reference

This document provides a structured overview of the bot's main command groups. The live command list in Discord remains the source of truth, so use `/help` if you need the latest details.

## Command Types

The bot supports two command styles:

- **Slash commands** such as `/play`
- **Prefix commands** such as `!play`

Not every feature is available in both styles, but most major systems support one or both.

## Music Commands

| Command                               | Purpose                                        |
| ------------------------------------- | ---------------------------------------------- |
| `/play <query>` or `!play <query>`    | Play a song or playlist                        |
| `/queue` or `!queue`                  | Show the current queue                         |
| `/pause`, `/resume`, `/skip`, `/stop` | Manage playback                                |
| `/loop <mode>` or `!loop <mode>`      | Set loop mode                                  |
| `/volume <value>`                     | Adjust playback volume                         |
| `/autoplay`                           | Toggle related-song playback                   |
| `/lyrics [song]`                      | Show lyrics for the current or requested track |

## Economy Commands

| Command                    | Purpose                             |
| -------------------------- | ----------------------------------- |
| `/balance [user]`          | Check coins, level, and XP          |
| `/daily`                   | Claim the daily reward              |
| `/weekly`                  | Claim the weekly reward             |
| `/leaderboard [type]`      | View balance, level, or XP rankings |
| `/shop`                    | Browse the server shop              |
| `/inventory [user]`        | View owned items                    |
| `/transfer @user <amount>` | Send coins to another user          |

## Game and Fun Commands

| Command                                                    | Purpose                          |
| ---------------------------------------------------------- | -------------------------------- |
| `/poll`                                                    | Create a poll                    |
| `/8ball <question>`                                        | Get a random answer              |
| `/meme`                                                    | Fetch a meme                     |
| `!minigames`                                               | Open the mini-game menu          |
| `/blackjack`, `/roulette`, `/slots`, `/mines`, `/coinflip` | Play economy-based games         |
| `!poker ...`                                               | Use the multiplayer poker system |
| `/gamestats [user]`                                        | Review game statistics           |

## Deals and Bundles

| Command                                  | Purpose                                                     |
| ---------------------------------------- | ----------------------------------------------------------- |
| `/humblebundle browse [type] [refresh]`  | Slash browser with tier prices and every game's MSRP        |
| `/humblebundle alerts channel:#deals`    | New-bundle alerts + daily price digest in that channel      |
| `/humblebundle status`                   | Alert channel, types, daily digest state and next expiry    |
| `/humblebundle digest`                   | Create/update the daily digest immediately                  |
| `/humblebundle off`                      | Pause alerts and the daily digest                           |
| `!humblebundle [games\|books\|software]` | Active Humble Bundles, soonest ending first                 |
| `!humblebundle all`                      | Every active bundle type at once                            |
| `!humblebundle refresh`                  | Bypass the 30-minute cache and re-fetch                     |
| `!humblebundle set #channel [type]`      | Post new/ended bundles and the daily digest in that channel |
| `!humblebundle status`                   | Show the alert channel, tracked bundles and next expiry     |
| `!humblebundle off`                      | Pause bundle alerts                                         |

Aliases: `!humble`, `!hb`, `!bundles`. Every bundle gets its own embed,
labelled with its kind (`🎮 Game bundle`, `📚 Book bundle`, `💻 Software
bundle`), with its artwork, a remaining-time bar, the end date, the headline,
listed value and a direct link. The embed also lists each tier's price and the
MSRP of every game/item in the bundle. Discord allows 10 embeds per message, so
a long list is spread over consecutive messages automatically. Admins (Manage
Server) get freshly fetched data on every run; everyone else is served the
30-minute cache.

Alerts: `!humblebundle set #deals` or `/humblebundle alerts channel:#deals`
points the bot at a channel. It checks every 30 minutes, posts one embed per
new bundle, and deletes that message when the bundle ends (falling back to a
"bundle ended" notice if it lacks Manage Messages or the message is already
gone). Existing bundles are seeded silently on setup, so enabling it never
dumps the whole catalogue into the channel.

Daily digest: enabled by default when you set the channel (hour defaults to
09:00 in the bot's local time). Once a day the bot creates or edits a compact
message with every active bundle, all tier prices and every game's MSRP, so the
channel stays current without reposting the whole catalogue. `/setup` →
**Humble Bundle** exposes the channel, types, daily toggle, hour and an
"Update digest now" action. State lives in `data/humbleBundleAlerts.json`.

## Moderation Commands

| Command                                              | Purpose                        |
| ---------------------------------------------------- | ------------------------------ |
| `/ban`, `/kick`, `/mute`, `/timeout`                 | Moderate members               |
| `/warnings add`, `/warnings list`, `/warnings clear` | Manage warnings                |
| `/purge <amount>`                                    | Remove messages                |
| `/lock`, `/unlock`, `/slowmode`                      | Manage channels                |
| `/automod ...`                                       | Configure auto-moderation      |
| `/modlog <channel>`                                  | Set the moderation log channel |

## Utility and Server Commands

| Command                                 | Purpose                                            |
| --------------------------------------- | -------------------------------------------------- |
| `/help` or `!help`                      | Open help menus                                    |
| `/ping`                                 | Check bot latency                                  |
| `/userinfo`, `/roleinfo`, `/serverinfo` | View information about users, roles, or the server |
| `/birthday`                             | Manage birthday settings                           |
| `/dashboard`                            | Open the in-Discord server dashboard               |
| `/setup config`                         | Alias for `/dashboard`                             |
| `/setup view`                           | Dump every configured value (paginated)            |
| `/analytics`                            | View analytics information                         |
| `/activity`                             | Review user activity summaries                     |
| `!config ...`                           | Change server-specific settings                    |

## Owner and Operations Commands

| Command                              | Purpose                                                        |
| ------------------------------------ | -------------------------------------------------------------- |
| `/mongodb-space`                     | Check MongoDB storage usage                                    |
| `/mongodb-sync status`               | View sync configuration                                        |
| `/mongodb-sync schedule`             | Switch between manual and timed updates                        |
| `/mongodb-sync run`                  | Trigger a sync immediately                                     |
| `/force-update-check [apply_update]` | Force-check GitHub for updates now (optionally check-only)     |
| `/testcommands`                      | Simulate every slash command; posts progress and a .txt report |
| `/system-stats`                      | Show CPU and memory information                                |
| `/botstatus`                         | Review bot health and status                                   |

## Command Discovery

If you are unsure which command to use:

1. Run `/help`
2. Open the relevant category
3. Use the slash command autocomplete in Discord

## Notes on Permissions

- Music administration usually requires a DJ role, administrator permission, or being alone with the bot in the voice channel
- Moderation commands require the corresponding Discord permissions
- Owner commands require `BOT_OWNER_ID` to be configured and matched

## Related Documentation

- [`SETUP.md`](SETUP.md) - installation and environment configuration
- [`GUIDE.md`](GUIDE.md) - operational guidance and feature overview
- [`QUICK_REFERENCE.md`](QUICK_REFERENCE.md) - quick lookup sheet
