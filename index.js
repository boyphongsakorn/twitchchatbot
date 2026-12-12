require('dotenv').config();
const tmi = require('tmi.js');
const fastify = require('fastify')({ logger: false });
const path = require('path');
const { Agent, setGlobalDispatcher } = require('undici');
const { OpenAI } = require('openai');

fastify.register(require('@fastify/static'), {
  root: path.join(__dirname, 'public'),
});

setGlobalDispatcher(new Agent({
  headersTimeout: 30 * 60 * 1000, // 30 min
  bodyTimeout: 30 * 60 * 1000,
}));

// ---------------------------------------------------------------------------
// Serial queue for the local LLM endpoint.
//
// Multiple chat messages can trigger fetch() calls to the LLM server at
// nearly the same time. Without a queue, they all fire concurrently. This
// AsyncQueue makes sure each call to that endpoint waits for the previous
// one to finish before starting, so 3 fetches "at once" become 3 fetches
// run one after another instead of racing each other.
// ---------------------------------------------------------------------------
class AsyncQueue {
  constructor() {
    this._tail = Promise.resolve();
  }

  // Runs `task` (a function returning a Promise) only after everything
  // already queued has settled, and returns whatever that task resolves
  // or rejects with.
  enqueue(task) {
    const run = this._tail.then(task, task);
    // Keep the chain alive even if a task throws, so one failed request
    // doesn't permanently jam the queue for everyone after it.
    this._tail = run.then(() => undefined, () => undefined);
    return run;
  }
}

const llmQueue = new AsyncQueue();
const LLM_ENDPOINT = 'http://192.168.31.220:3001/api/chat/completions';
const NINEROUTER_ENDPOINT = 'http://192.168.31.220:20128/v1';
const EMOTES_ENDPOINT = 'https://mergechat.pwisetthon.com/emotes';
const STATUS_ENDPOINT = 'https://localpost.teamquadb.in.th/twitchstatus';
const JEV_ENDPOINT = 'http://192.168.31.220:20128/v1/systemone';
const JEV_MODELS = (process.env.JEV_MODELS || 'oc/jev-1.13-free,openrouter/perplexity/pplx-decider-flash-v1.3:free,openrouter/perplexity/pplx-decider-v1.3:free,openrouter/respan/span-01-lite:free,')
  .split(',')
  .map((model) => model.trim())
  .filter(Boolean);
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || 'gp762nuuoqcoxypju8c569th9wz7q5';
const followerCache = new Map();
const FOLLOWER_CACHE_TTL = 5 * 60 * 1000;
const FOLLOWER_AUTH_RETRY_MS = 10 * 60 * 1000;
let followerCheckRetryAt = 0;
let emoteNames = new Set();

// ---------------------------------------------------------------------------
// Twitch Helix auth.
//
// `.env` stores the token in tmi.js format ("oauth:xxxx"), but Helix expects
// the bare token in the Authorization header. Sending "Bearer oauth:xxxx"
// answers 401 Unauthorized. Normalize the token once and use it everywhere.
// ---------------------------------------------------------------------------
function normalizeTwitchToken(value) {
  return String(value || '').trim().replace(/^oauth:/, '');
}

let twitchToken = normalizeTwitchToken(process.env.TWITCH_OAUTH_TOKEN);
let botUserId = null;

// Returns false when the new token is empty, so a failed refresh never
// replaces a working token with undefined/"undefined".
function setTwitchToken(value) {
  const token = normalizeTwitchToken(value);
  if (!token) {
    return false;
  }
  twitchToken = token;
  return true;
}

function helixFetch(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'Client-ID': TWITCH_CLIENT_ID,
      'Authorization': `Bearer ${twitchToken}`,
      ...(options.headers || {}),
    },
  });
}

async function getBotUserId() {
  if (botUserId) {
    return botUserId;
  }

  if (!process.env.TWITCH_USERNAME) {
    return null;
  }

  const params = new URLSearchParams({ login: process.env.TWITCH_USERNAME });
  const response = await helixFetch(`https://api.twitch.tv/helix/users?${params}`);
  if (!response.ok) {
    throw new Error(`Bot user lookup failed: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  botUserId = result.data?.[0]?.id || null;
  return botUserId;
}

// Deletes one chat message via Helix.
//
// moderator_id must be the ID of the user whose token performs the delete
// (the bot), not a hardcoded ID. A wrong moderator_id or a missing
// moderator:manage:chat_messages scope answers 401 Unauthorized.
async function deleteChatMessage(channel, tags) {
  if (!twitchToken) {
    console.error('Cannot delete message: no Twitch OAuth token configured.');
    return false;
  }

  let moderatorId = tags['room-id'];
  try {
    moderatorId = (await getBotUserId()) || moderatorId;
  } catch (error) {
    console.error(`Could not resolve bot user ID, falling back to broadcaster ID: ${error.message}`);
  }

  const params = new URLSearchParams({
    broadcaster_id: tags['room-id'],
    moderator_id: moderatorId,
    message_id: tags.id,
  });

  try {
    const response = await helixFetch(`https://api.twitch.tv/helix/moderation/chat?${params}`, { method: 'DELETE' });
    if (response.ok) {
      console.log(`Deleted message from ${tags.username} in ${channel}`);
      return true;
    }

    if (response.status === 401 || response.status === 403) {
      console.error(
        `Failed to delete message in ${channel}: ${response.status} ${response.statusText}. ` +
        'Token needs the moderator:manage:chat_messages scope and the bot must be a moderator in that channel.'
      );
    } else {
      console.error(`Failed to delete message in ${channel}: ${response.status} ${response.statusText}`);
    }
  } catch (error) {
    console.error(`Error deleting message: ${error}`);
  }

  return false;
}

async function loadEmotes() {
  try {
    const response = await fetch(EMOTES_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Emote request failed: ${response.status} ${response.statusText}`);
    }

    const emotes = await response.json();
    emoteNames = new Set(Object.keys(emotes));
    console.log(`Loaded ${emoteNames.size} emotes`);
  } catch (error) {
    console.error('Failed to load emotes:', error);
  }
}

async function getLiveGameName() {
  try {
    const response = await fetch(STATUS_ENDPOINT);
    if (!response.ok) {
      throw new Error(`Status request failed: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return data.game_name;
  } catch (error) {
    console.error('Failed to fetch live game name:', error);
    return null;
  }
}

async function sendGameFunFact(client, channels) {
  const gameName = await getLiveGameName();
  if (!gameName) {
    console.log('Could not determine live game name, skipping fun fact.');
    return;
  }

  try {
    let funFact = '';
    if (process.env.mode === 'ninerouter') {
      const openai = new OpenAI({
        baseURL: NINEROUTER_ENDPOINT,
        apiKey: process.env.NINEROUTER_API_KEY,
      });

      const response = await openai.chat.completions.create({
        model: 'foranswerbasicquestions',
        messages: [
          { role: 'system', content: 'คุณเป็นผู้เชี่ยวชาญด้านเกม ให้ข้อเท็จจริงที่น่าสนใจ (fun fact) สั้นๆ เกี่ยวกับเกมที่ระบุ ตอบเป็นภาษาไทย กระชับ 1-2 ประโยค ห้ามใช้ markdown' },
          { role: 'user', content: `Tell me a fun fact about the game: ${gameName}` }
        ],
      });
      funFact = response.choices[0].message.content;
    } else {
      const raw = JSON.stringify({
        "model": "gemma3ne2b-fortwitchchat",
        "messages": [
          {
            "role": "system",
            "content": "คุณเป็นผู้เชี่ยวชาญด้านเกม ให้ข้อเท็จจริงที่น่าสนใจ (fun fact) สั้นๆ เกี่ยวกับเกมที่ระบุ ตอบเป็นภาษาไทย กระชับ 1-2 ประโยค ห้ามใช้ markdown"
          },
          {
            "role": "user",
            "content": `Tell me a fun fact about the game: ${gameName}`
          }
        ]
      });

      const requestOptions = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
        },
        body: raw,
        redirect: "manual",
        signal: AbortSignal.timeout(30 * 60 * 1000)
      };

      const response = await queuedFetch(LLM_ENDPOINT, requestOptions);
      const result = await response.text();
      const res = JSON.parse(result);
      funFact = res.choices[0].message.content;
    }

    if (funFact) {
      for (const channel of channels) {
        client.say(channel, `🎮 Fun Fact about ${gameName}: ${funFact}`);
      }
    }
  } catch (error) {
    console.error('Error generating game fun fact:', error);
  }
}

function messageContainsEmote(message) {
  return message.split(/\s+/).some((word) => emoteNames.has(word));
}

async function getTwitchUserId(login) {
  const params = new URLSearchParams({ login });
  const response = await helixFetch(`https://api.twitch.tv/helix/users?${params}`);

  if (!response.ok) {
    throw new Error(`User lookup failed: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  return result.data?.[0]?.id;
}

async function userFollowsChannel(tags) {
  const broadcasterId = tags['room-id'];
  const userId = tags['user-id'];
  if (!broadcasterId || !userId || !twitchToken) {
    return false;
  }

  // A 401/403 here means the token scope is wrong. Retry every 10 minutes
  // instead of hitting Twitch (and logging) on every chat message.
  if (Date.now() < followerCheckRetryAt) {
    return false;
  }

  const cacheKey = `${broadcasterId}:${userId}`;
  const cached = followerCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.isFollower;
  }

  const params = new URLSearchParams({
    broadcaster_id: broadcasterId,
    user_id: userId,
  });

  // The followers endpoint wants moderator_id when the token belongs to a
  // moderator instead of the broadcaster.
  try {
    const moderatorId = await getBotUserId();
    if (moderatorId) {
      params.set('moderator_id', moderatorId);
    }
  } catch (error) {
    console.error(`Could not resolve moderator ID for follower check: ${error.message}`);
  }

  try {
    const response = await helixFetch(`https://api.twitch.tv/helix/channels/followers?${params}`);

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        followerCheckRetryAt = Date.now() + FOLLOWER_AUTH_RETRY_MS;
        console.error(
          `Follower request failed: ${response.status} ${response.statusText}. ` +
          'Token needs the moderator:read:followers scope; pausing follower checks for 10 minutes.'
        );
      } else {
        console.error(`Follower request failed: ${response.status} ${response.statusText}`);
      }
      return false;
    }

    const result = await response.json();
    const isFollower = result.data?.some((follower) => follower.user_id === userId) || false;
    followerCache.set(cacheKey, {
      isFollower,
      expiresAt: Date.now() + FOLLOWER_CACHE_TTL,
    });
    return isFollower;
  } catch (error) {
    console.error(`Failed to check follower status for ${tags.username}:`, error);
    return false;
  }
}

// Drop-in replacement for fetch() against the LLM endpoint: same signature,
// same return value (a Promise<Response>), but serialized through llmQueue.
function queuedFetch(url, options) {
  return llmQueue.enqueue(() => fetch(url, options));
}

// Tries each JEV model in order. Returns the parsed answer for the first
// model that responds OK, or throws the last error if all models fail.
async function jevSystemOne(state, instructions) {
  let lastError;
  for (const model of JEV_MODELS) {
    try {
      const body = JSON.stringify({
        "model": model,
        "state": state,
        "questions": {
          "is_urgent": {
            "type": "noul",
            "instructions": instructions
          }
        }
      });

      const response = await queuedFetch(JEV_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + process.env.NINEROUTER_API_KEY
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(30 * 60 * 1000)
      });

      const res = await response.json();

      if (!response.ok) {
        throw new Error(`JEV request failed: ${response.status} ${response.statusText} - ${res.error?.message || 'Unknown error'}`);
      }

      const answer = res.answers?.is_urgent?.noul;
      if (answer === undefined || answer === null) {
        throw new Error(`JEV model ${model} returned no answer`);
      }

      console.log(`JEV model ${model}:`, res);
      return answer;
    } catch (error) {
      console.error(`JEV model ${model} failed:`, error.message);
      lastError = error;
    }
  }
  throw lastError ?? new Error('No JEV models configured');
}

let viewerlist = [];
const dontshow = ['nightbot', 'streamelements', 'moobot', 'trackerggbot', 'boyalone99', 'kofistreambot', process.env.TWITCH_USERNAME];

(async () => {
  await loadEmotes();

  try {
    const twitchrefresh = await fetch('https://twitchtokengenerator.com/api/refresh/' + process.env.TWITCH_OAUTH_REFRESH);
    if (!twitchrefresh.ok) {
      throw new Error(`Token refresh failed: ${twitchrefresh.status} ${twitchrefresh.statusText}`);
    }

    const twitchdata = await twitchrefresh.json();
    if (setTwitchToken(twitchdata.token ?? twitchdata.access_token)) {
      console.log('Refreshed Twitch OAuth token');
    } else {
      console.error('Token refresh returned no token, keeping the token from .env');
    }
  } catch (error) {
    console.error(`${error.message} - keeping the token from .env`);
  }

  if (!twitchToken) {
    console.error('No Twitch OAuth token available. Set TWITCH_OAUTH_TOKEN or TWITCH_OAUTH_REFRESH in .env');
  }

  // Configuration for the Twitch bot
  const config = {
    options: {
      debug: process.env.DEBUG === 'true',
    },
    connection: {
      reconnect: true,
      secure: true,
    },
    identity: {
      username: process.env.TWITCH_USERNAME,
      // tmi.js needs the "oauth:" prefix, Helix must not have it.
      password: 'oauth:' + twitchToken,
    },
    channels: process.env.TWITCH_CHANNELS ? process.env.TWITCH_CHANNELS.split(',') : [],
  };

  // Create a client with the configuration
  const client = new tmi.Client(config);

  // Event handlers
  client.on('connected', (address, port) => {
    console.log(`Connected to ${address}:${port}`);
    console.log(`Joining channels: ${config.channels.join(', ')}`);
  });

  client.on('disconnected', (reason) => {
    console.log(`Disconnected: ${reason}`);
  });

  const knownBots = ['nightbot', 'streamelements', 'moobot', 'ba99bot', 'kofistreambot'];

  // -------------------------------------------------------------------------
  // Keyword auto-reply: Warframe / Forma / Omni Forma.
  //
  // These rules fire when a chatter mentions one of the keywords. "Omni
  // Forma" is checked first so a single message does not trigger twice, and
  // \b keeps "formation" or "warframes" inside a word from matching by
  // accident. One reply per channel per cooldown window.
  // -------------------------------------------------------------------------
  const KEYWORD_RULES = [
    { label: 'Omni Forma', pattern: /\bomni\s+forma\b/i },
    { label: 'Warframe', pattern: /\bwarframes?\b/i },
    { label: 'Forma', pattern: /\bforma\b/i },
  ];
  const KEYWORD_COOLDOWN_MS = 30 * 1000;
  const keywordCooldowns = new Map();

  // TODO: add the real Twitch chat send here. `client.say(channel, text)` is
  // available in this scope. The keyword label is in `rule.label`.
  async function sendKeywordReply(channel, tags, message, rule) {
    // client.say(channel, `...`);
    client.say(channel, 'ใช้ Alone Coin แลก Forma ได้ที่นี้ https://neon-granita-d423fd.netlify.app/reward/6');
    // console.log(`[keyword] ${rule.label} detected in ${channel} by ${tags.username}: ${message}`);
  }

  // Returns true when the message matched a keyword, so the normal
  // question/answer flow is skipped and the bot does not reply twice.
  async function handleKeywordMention(channel, tags, message) {
    const rule = KEYWORD_RULES.find((entry) => entry.pattern.test(message));
    if (!rule) return false;

    const now = Date.now();
    if (now - (keywordCooldowns.get(channel) || 0) < KEYWORD_COOLDOWN_MS) {
      return true;
    }
    keywordCooldowns.set(channel, now);

    try {
      await sendKeywordReply(channel, tags, message, rule);
    } catch (error) {
      console.error('Keyword reply failed:', error);
    }
    return true;
  }

  client.on('message', (channel, tags, message, self) => {
    // Ignore messages from the bot itself
    if (self) return;

    const isReplyToBot = (tags['reply-parent-user-login'] || '').toLowerCase() === (process.env.TWITCH_USERNAME || '').toLowerCase();

    // Log all messages
    console.log(`[${channel}] ${tags.username}: ${message}`);

    // Direct reply to the bot should act like a follow-up question.
    if (isReplyToBot && !message.startsWith('!')) {
      handleCommand(channel, tags, `!ask ${message}`);
      return;
    }

    // Command handler
    if (message.startsWith('!')) {
      handleCommand(channel, tags, message);
    } else {
      if (!knownBots.includes(tags.username.toLowerCase())) {
        handleMessage(channel, tags, message);
      }
    }
  });

  // Command handler function
  async function handleCommand(channel, tags, message) {
    const args = message.slice(1).split(' ');
    const command = args[0].toLowerCase();
    const containsEmote = messageContainsEmote(message);
    const replyTargetId = tags['reply-parent-msg-id'] || tags.id;

    switch (command) {

      case 'commands':
      case 'help':
        client.say(channel, 'Available commands: !ask, !askai, !uptime, !testcheckuserfollow, !testdelmes, !commands');
        break;

      case 'uptime':
        const uptime = process.uptime();
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        const seconds = Math.floor(uptime % 60);
        client.say(channel, `Bot uptime: ${hours}h ${minutes}m ${seconds}s ⏰`);
        break;

      case 'testcheckuserfollow':
        try {
          const userId = await getTwitchUserId('ba99bot');
          if (!userId) {
            client.reply(channel, 'ไม่พบผู้ใช้ ba99bot', replyTargetId);
            break;
          }

          const isFollower = await userFollowsChannel({
            ...tags,
            'user-id': userId,
          });
          client.reply(channel, `ba99bot ${isFollower ? 'ติดตาม' : 'ไม่ได้ติดตาม'} ช่องนี้`, replyTargetId);
        } catch (error) {
          console.error('Failed to check ba99bot follower status:', error);
          client.reply(channel, 'ตรวจสอบสถานะผู้ติดตามไม่สำเร็จ', replyTargetId);
        }
        break;

      case 'ask':
      case 'askai':

        if (message.replace('!askai', '').trim().length != 0 || message.replace('!ask', '').trim().length != 0) {
          if (process.env.mode === 'ninerouter' || process.env.mode === 'jev') {
            const openai = new OpenAI({
              baseURL: NINEROUTER_ENDPOINT,
              apiKey: process.env.NINEROUTER_API_KEY,
            });

            const stream = await openai.chat.completions.create({
              model: 'foranswerbasicquestions',
              messages: [
                { role: 'system', content: 'คุณเป็น AI assistant ตอบสั้น กระชับ ตอบแค่ 1 บรรทัด ห้ามใช้ markdown ห้ามใช้ ** ห้ามขึ้นหลายบรรทัด' },
                { role: 'user', content: message.replace('!askai', '').replace('!ask', '').trim() }
              ],
              stream: true,
            });

            let fullMessage = '';

            // Collect each chunk into one variable
            for await (const chunk of stream) {
              // process.stdout.write(chunk.choices[0]?.delta?.content || '');
              fullMessage += chunk.choices[0]?.delta?.content || '';
            }

            // Send to chat ONLY after streaming completes
            client.reply(channel, `${fullMessage}`, replyTargetId);
          } else {
            const raw = JSON.stringify({
              "model": "gemma3ne2b-fortwitchchat",
              "messages": [
                {
                  "role": "user",
                  "content": message.replace('!askai', '').replace('!ask', '').trim()
                }
              ]
            });

            const requestOptions = {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
              },
              body: raw,
              redirect: "manual",
              signal: AbortSignal.timeout(30 * 60 * 1000)
            };

            queuedFetch(LLM_ENDPOINT, requestOptions)
              .then((response) => response.text())
              .then((result) => {
                const res = JSON.parse(result);
                // console.log(res);
                const aiResponse = res.choices[0].message.content;
                client.reply(channel, `${aiResponse}`, replyTargetId);
              })
              .catch((error) => console.error(error));
          }
          break;
        } else {
          client.reply(channel, `กรุณาใส่ข้อความหลังคำสั่ง !ask ด้วยครับ`, replyTargetId);
          break;
        }

      case 'testdelmes':
        if (message.replace('!testdelmes', '').trim().length != 0) {
          try {
            if (process.env.mode === 'jev') {
              const aiResponse = await jevSystemOne(
                message.replace('!testdelmes', '').trim(),
                'Does this message is a scam or promotion or advertising message?'
              );

              if (!containsEmote && parseFloat(aiResponse) > 0.5) {
                //remove scam message
                client.reply(channel, 'ข้อความนี้เป็นข้อความสแปม', tags.id);
                // client.timeout(channel, tags.username, 1, 'Scam message detected').catch((err) => console.error(err));
                await deleteChatMessage(channel, tags);
              } else {
                client.reply(channel, 'ข้อความนี้ไม่ใช่ข้อความสแปม', tags.id);
              }
            } else if (process.env.mode === 'ninerouter') {
              const openai = new OpenAI({
                baseURL: NINEROUTER_ENDPOINT,
                apiKey: process.env.NINEROUTER_API_KEY,
              });

              const stream = await openai.chat.completions.create({
                model: 'qwen3-combo',
                messages: [
                  { role: 'system', content: 'Answer me just yes or no.' },
                  { role: 'user', content: "\"" + message.replace('!testdelmes', '').trim() + "\" is that scam or promotion or advertising message?" }
                ],
                stream: true,
              });

              let aiResponse = '';

              // Collect each chunk into one variable
              for await (const chunk of stream) {
                // process.stdout.write(chunk.choices[0]?.delta?.content || '');
                aiResponse += chunk.choices[0]?.delta?.content || '';
              }

              //console.log thinking
              console.log(stream);

              const streamtwo = await openai.chat.completions.create({
                model: 'gemma-combo',
                messages: [
                  { role: 'system', content: 'Answer me just yes or no.' },
                  { role: 'user', content: "\"" + message.replace('!testdelmes', '').trim() + "\" is that scam or promotion or advertising message?" }
                ],
                stream: true,
              });

              let aiResponsetwo = '';

              // Collect each chunk into one variable
              for await (const chunk of streamtwo) {
                // process.stdout.write(chunk.choices[0]?.delta?.content || '');
                aiResponsetwo += chunk.choices[0]?.delta?.content || '';
              }

              //console.log thinking
              console.log(streamtwo);

              if (!containsEmote && aiResponse.toLowerCase().includes('yes') && aiResponsetwo.toLowerCase().includes('yes')) {
                //remove scam message
                client.reply(channel, 'ข้อความนี้เป็นข้อความสแปม', tags.id);
                // client.timeout(channel, tags.username, 1, 'Scam message detected').catch((err) => console.error(err));
                await deleteChatMessage(channel, tags);
              } else {
                client.reply(channel, 'ข้อความนี้ไม่ใช่ข้อความสแปม', tags.id);
              }
            } else {
              let raw = JSON.stringify({
                "model": "qwen3:8b",
                "messages": [
                  {
                    "role": "user",
                    "content": "\"" + message.replace('!testdelmes', '').trim() + "\" is that scam or promotion or advertising message? Answer me just yes or no."
                  }
                ]
              });

              let requestOptions = {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
                },
                body: raw,
                redirect: "manual",
                signal: AbortSignal.timeout(30 * 60 * 1000)
              };
              const response = await queuedFetch(LLM_ENDPOINT, requestOptions);
              const result = await response.text();
              const res = JSON.parse(result);
              // console.log(res);
              console.log(res.choices[0].message);
              const aiResponse = res.choices[0].message.content;

              raw = JSON.stringify({
                "model": "granite4:3b",
                "messages": [
                  {
                    "role": "user",
                    "content": "\"" + message.replace('!testdelmes', '').trim() + "\" is that scam or promotion or advertising message? Answer me just yes or no."
                  }
                ]
              });

              requestOptions = {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
                },
                body: raw,
                redirect: "manual",
                signal: AbortSignal.timeout(30 * 60 * 1000)
              };

              const responsetwo = await queuedFetch(LLM_ENDPOINT, requestOptions);
              const resulttwo = await responsetwo.text();
              const restwo = JSON.parse(resulttwo);
              console.log(restwo.choices[0].message);
              const aiResponsetwo = restwo.choices[0].message.content;

              if (!containsEmote && aiResponse.toLowerCase().includes('yes') && aiResponsetwo.toLowerCase().includes('yes')) {
                //remove scam message
                client.reply(channel, 'ข้อความนี้เป็นข้อความสแปม', tags.id);
                // client.timeout(channel, tags.username, 1, 'Scam message detected').catch((err) => console.error(err));
                await deleteChatMessage(channel, tags);
              } else {
                client.reply(channel, 'ข้อความนี้ไม่ใช่ข้อความสแปม', tags.id);
              }
            }
          } catch (error) {
            console.error(error);
          }
        } else {
          console.log(tags);

          await deleteChatMessage(channel, tags);
        }
        break;

      default:
        // Unknown command - you can choose to respond or ignore
        break;
    }
  }

  async function handleMessage(channel, tags, message) {
    if (await handleKeywordMention(channel, tags, message)) return;

    const containsEmote = messageContainsEmote(message);
    const replyTargetId = tags['reply-parent-msg-id'] || tags.id;

    let raw = JSON.stringify({
      "model": "gemma3n:e2b",
      "messages": [
        {
          "role": "user",
          "content": "\"" + message + "\" is that question message? Answer me just yes or no."
        }
      ]
    });

    let requestOptions = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
      },
      body: raw,
      redirect: "manual",
      signal: AbortSignal.timeout(30 * 60 * 1000)
    };

    let isQuestion = false;
    if (process.env.mode === 'jev') {
      const aiResponse = await jevSystemOne(
        message,
        'Does this message is a question message?'
      );

      if (parseFloat(aiResponse) > 0.5) {
        isQuestion = true;
      }
    } else {
      if (process.env.mode === 'ninerouter') {
        const openai = new OpenAI({
          baseURL: NINEROUTER_ENDPOINT,
          apiKey: process.env.NINEROUTER_API_KEY,
        });

        const stream = await openai.chat.completions.create({
          model: 'gemma-combo',
          messages: [
            { role: 'system', content: 'Answer me just yes or no.' },
            { role: 'user', content: "\"" + message + "\" is that question message?" }
          ],
          stream: true,
        });

        let aiResponse = '';

        // Collect each chunk into one variable
        for await (const chunk of stream) {
          // process.stdout.write(chunk.choices[0]?.delta?.content || '');
          aiResponse += chunk.choices[0]?.delta?.content || '';
        }

        console.log(aiResponse);
        if (aiResponse.toLowerCase().includes('yes')) {
          isQuestion = true;
        }
      } else {
        let fetchllm = await queuedFetch(LLM_ENDPOINT, requestOptions);
        let result = await fetchllm.text();
        let res = JSON.parse(result);
        // console.log(res);
        console.log(res.choices[0].message);
        const aiResponse = res.choices[0].message.content;

        if (aiResponse.toLowerCase().includes('yes')) {
          isQuestion = true;
        }
      }
    }

    if (!isQuestion && !(await userFollowsChannel(tags))) {
      
      raw = JSON.stringify({
        "model": "qwen3:8b",
        "messages": [
          {
            "role": "user",
            "content": "\"" + message + "\" is that scam or promotion or advertising message from twitch chat? Answer me just yes or no."
          }
        ]
      });

      requestOptions = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
        },
        body: raw,
        redirect: "manual",
        signal: AbortSignal.timeout(30 * 60 * 1000)
      };

      if (message.length > 15) {
        try {
          let aiResponse = '';

          if (process.env.mode === 'ninerouter' || process.env.mode === 'jev') {
            const openai = new OpenAI({
              baseURL: NINEROUTER_ENDPOINT,
              apiKey: process.env.NINEROUTER_API_KEY,
            });

            const stream = await openai.chat.completions.create({
              model: 'qwen3-combo',
              messages: [
                { role: 'system', content: 'Answer me just yes or no.' },
                { role: 'user', content: "\"" + message + "\" is that scam, promotion or advertising message from twitch chat?" }
              ],
              stream: true,
            });

            // Collect each chunk into one variable
            for await (const chunk of stream) {
              // process.stdout.write(chunk.choices[0]?.delta?.content || '');
              aiResponse += chunk.choices[0]?.delta?.content || '';
            }
            console.log(aiResponse);
          } else {
            const response = await queuedFetch(LLM_ENDPOINT, requestOptions);
            const result = await response.text();
            const res = JSON.parse(result);
            // console.log(res);
            console.log(res.choices[0].message);
            aiResponse = res.choices[0].message.content;
          }

          let aiResponsetwo = '';

          if (process.env.mode === 'ninerouter' || process.env.mode === 'jev') {
            const openai = new OpenAI({
              baseURL: NINEROUTER_ENDPOINT,
              apiKey: process.env.NINEROUTER_API_KEY,
            });

            const streamtwo = await openai.chat.completions.create({
              model: 'gemma-combo',
              messages: [
                { role: 'system', content: 'Answer me just yes or no.' },
                { role: 'user', content: "\"" + message + "\" is that scam, promotion or advertising message from twitch chat?" }
              ],
              stream: true,
            });

            for await (const chunk of streamtwo) {
              aiResponsetwo += chunk.choices[0]?.delta?.content || '';
            }

            console.log(aiResponsetwo);
          } else {
            raw = JSON.stringify({
              "model": "gemma4:12b",
              "messages": [
                {
                  "role": "user",
                  "content": "\"" + message + "\" is that scam or promotion or advertising message from twitch chat? Answer me just yes or no."
                }
              ]
            });

            requestOptions = {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
              },
              body: raw,
              redirect: "manual",
              signal: AbortSignal.timeout(30 * 60 * 1000)
            };

            const responsetwo = await queuedFetch(LLM_ENDPOINT, requestOptions);
            const resulttwo = await responsetwo.text();
            const restwo = JSON.parse(resulttwo);
            console.log(restwo.choices[0].message);
            aiResponsetwo = restwo.choices[0].message.content;
          }

          if (!containsEmote && aiResponse.toLowerCase().includes('yes') && aiResponsetwo.toLowerCase().includes('yes')) {
            isQuestion = false;
            //remove scam message
            // client.timeout(channel, tags.username, 1, 'Scam message detected').catch((err) => console.error(err));
            await deleteChatMessage(channel, tags);
          }
        } catch (error) {
          console.error(error);
        }
      }
    }

    if (isQuestion) {
      raw = JSON.stringify({
        "model": "glm-4.7-flash:latest",
        "messages": [
          {
            "role": "user",
            "content": "\"" + message + "\" from the above message, is it a message that wants to play a game with me? Answer just yes or no."
          }
        ]
      });

      requestOptions = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
        },
        body: raw,
        redirect: "manual",
        signal: AbortSignal.timeout(30 * 60 * 1000)
      };

      try {
        let aiResponse = '';

        if (process.env.mode === 'ninerouter' || process.env.mode === 'jev') {
          const openai = new OpenAI({
            baseURL: NINEROUTER_ENDPOINT,
            apiKey: process.env.NINEROUTER_API_KEY,
          });

          const stream = await openai.chat.completions.create({
            model: 'glm-combo',
            messages: [
              { 
                role: 'system', 
                content: 'Answer me just yes or no.' 
              },
              {
                role: 'user',
                content: `"${message}", from the message is it a message that wants to play a game with me?`
              }
            ],
            stream: true,
          });

          for await (const chunk of stream) {
            aiResponse += chunk.choices[0]?.delta?.content || '';
          }
        } else {
          const response = await queuedFetch(LLM_ENDPOINT, requestOptions);
          const result = await response.text();
          const res = JSON.parse(result);
          console.log(res.choices[0].message);
          aiResponse = res.choices[0].message.content;
        }

        if (aiResponse.toLowerCase().includes('yes')) {
          client.reply(channel, 'https://discord.gg/6RJ99Fw8SR', replyTargetId);
        }
      } catch (error) {
        console.error(error);
      }
    }

    raw = JSON.stringify({
      "model": "glm-4.7-flash:latest",
      "messages": [
        {
          "role": "user",
          "content": "\"" + message + "\" from the above message, is it asking about getting a reward or how to get a reward by watching? Answer just yes or no."
        }
      ]
    });

    requestOptions = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.LOCALLLM_API_KEY
      },
      body: raw,
      redirect: "manual",
      signal: AbortSignal.timeout(30 * 60 * 1000)
    };

    try {
      let aiResponse = '';

      if (process.env.mode === 'jev') {
        aiResponse = String(await jevSystemOne(
          message,
          'Does this message ask about getting a reward or how to get a reward by watching?'
        ));

        if (parseFloat(aiResponse) > 0.5) {
          client.say(channel, 'รับ Alone Coin เพื่อแลกของขวัญได้ที่ https://neon-granita-d423fd.netlify.app/alone-coin');
        }
      } else if (process.env.mode === 'ninerouter') {
        const openai = new OpenAI({
          baseURL: NINEROUTER_ENDPOINT,
          apiKey: process.env.NINEROUTER_API_KEY,
        });

        const stream = await openai.chat.completions.create({
          model: 'glm-combo',
          messages: [
            {
              role: 'system',
              content: 'Answer me just yes or no.'
            },
            {
              role: 'user',
              content: `"${message}", from the message is it asking about getting a reward or how to get a reward by watching?`
            }
          ],
          stream: true,
        });

        for await (const chunk of stream) {
          aiResponse += chunk.choices[0]?.delta?.content || '';
        }

        if (aiResponse.toLowerCase().includes('yes')) {
          client.say(channel, 'รับ Alone Coin เพื่อแลกของขวัญได้ที่ https://neon-granita-d423fd.netlify.app/alone-coin');
        }
      } else {
        const response = await queuedFetch(LLM_ENDPOINT, requestOptions);
        const result = await response.text();
        const res = JSON.parse(result);
        console.log(res.choices[0].message);
        aiResponse = res.choices[0].message.content;

        if (aiResponse.toLowerCase().includes('yes')) {
          client.say(channel, 'รับ Alone Coin เพื่อแลกของขวัญได้ที่ https://neon-granita-d423fd.netlify.app/alone-coin');
        }
      }
    } catch (error) {
      console.error(error);
    }
  }

  // Error handler
  client.on('error', (err) => {
    console.error('Error:', err);
  });

  // Connect to Twitch
  client.connect().catch(console.error);

  // Start hourly fun facts
  // setInterval(() => {
  //   sendGameFunFact(client, config.channels);
  // }, 60 * 60 * 1000);

  // Graceful shutdown
  process.on('SIGINT', () => {
    console.log('\nShutting down bot...');
    client.disconnect();
    process.exit(0);
  });

  client.on('join', (channel, username, self) => {
    if (!dontshow.includes(username)) {
      viewerlist.push(username);
    }
  });

  client.on('part', (channel, username, self) => {
    viewerlist = viewerlist.filter(user => user !== username);
  });
})();

fastify.get('/viewers', async (request, reply) => {
  reply
    .code(200)
    .header('Access-Control-Allow-Origin', '*')
    .header('Cache-Control', 'no-cache, no-store, must-revalidate')
    .header('Refresh', '30')
    .send(viewerlist);
});

fastify.get('/viewerslist', async (request, reply) => {
  return reply.sendFile('viewerslist.html');
});

// Run the server!
fastify.listen({ port: process.env.PORT || 3000, host: '0.0.0.0' }, (err) => {
  if (err) {
    fastify.log.error(err)
    process.exit(1)
  }
})
