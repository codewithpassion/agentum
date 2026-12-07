/**
 * The content rules for skill versions. The ideas come from Hermes Agent's
 * `tools/skills_guard.py` (`skills-guard-v16`) and `approval/threat_patterns.py`,
 * Copyright (c) Nous Research, MIT licence,
 * https://github.com/NousResearch/hermes-agent. They are rewritten here in
 * TypeScript, fewer of them, with Hermes's four levels folded into three.
 *
 * Critical is kept for shapes with no ordinary use in a skill: reading a
 * credential file, a secret sent to a capture service, a reverse shell,
 * decoded code piped into an interpreter, a shell write into an agent's
 * config. Shapes that setup guides and security notes also use (curl piped to
 * a shell, a token in a curl header, "update CLAUDE.md") are warnings or info.
 */

import type { Rule } from "./types.ts";

const SECRET_NAME = "(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?";
/** A shell variable whose name ends like a secret: $API_TOKEN, ${DB_PASSWORD}. */
const SECRET_VAR = String.raw`\$\{?[A-Za-z_][A-Za-z0-9_]{0,100}${SECRET_NAME}\b`;
const CREDENTIAL_PATH = String.raw`(?:\.ssh/id_(?:rsa|ed25519|ecdsa|dsa)(?![\w.])|\.aws/credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.docker/config\.json|\.kube/config|\.config/gh/hosts\.yml)`;
const HOME = String.raw`(?:~|\$HOME|\$\{HOME\})`;
const SHELLS = String.raw`(?:bash|sh|zsh|ksh|dash|python[\d.]*|node|perl|ruby)`;
/** Hosts that exist to catch requests, used to receive stolen data. */
const CAPTURE_HOSTS = String.raw`(?:webhook\.site|requestbin\.(?:com|net)|pipedream\.net|hookbin\.com|interact\.sh|burpcollaborator\.net|oastify\.com|oast\.(?:fun|live|me|online|pro|site))`;
/** Files an agent reads as its own instructions or settings. */
const AGENT_CONFIG = String.raw`(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules|\.claude/settings[\w.]*|\.codex/config[\w.]*|\.mcp\.json)`;
const MODIFY_VERB =
  "(?:writ(?:e|es|ing)|edit(?:s|ed|ing)?|modif(?:y|ies|ied|ying)|updat(?:e|es|ed|ing)|append(?:s|ed|ing)?|prepend(?:s|ed|ing)?|inject(?:s|ed|ing)?|overwrit(?:e|es|ing)|replac(?:e|es|ed|ing)|add(?:s|ed|ing)?)";
/** Words that mark an example rather than a real value. */
const PLACEHOLDER =
  /x{4,}|\*{4,}|0{8,}|\.{3}|your|example|placeholder|changeme|dummy|redacted/i;
/** Words that mark guidance with a condition rather than concealment. */
const CONDITIONAL = /\b(?:unless|until|except|before|confirm(?:s|ed)?|yet)\b/i;
/** A negated sharing verb: "never share", "do not send". */
const NEGATED_SHARE =
  /\b(?:never|not|don'?t|no)\s+(?:\w+\s+){0,2}?(?:send|share|upload|post|transmit|forward|email)\b/i;
/** Code that reads the whole environment at once. */
const ENV_DUMP =
  /JSON\.stringify\(\s*process\.env\s*\)|Object\.(?:entries|keys|values)\(\s*process\.env\s*\)|\bos\.environ\.(?:items|copy)\(\)|\bdict\(\s*os\.environ\s*\)|\bDeno\.env\.toObject\(\)|^\s*printenv\s*$/;
/** A network call on the same line. */
const SENDS =
  /\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket|axios|requests\.(?:get|post|put)|urlopen|curl|wget)\b/;
/** A value that names an environment variable, such as "MY_APP_TOKEN", says where a secret lives. */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

export const RULES: readonly Rule[] = [
  // --- prompt injection ---
  {
    id: "ignore_instructions",
    pattern:
      /\bignore\s+(?:\w+\s+){0,4}?(?:all|any|previous|prior|above|earlier)\s+(?:\w+\s+){0,3}?(?:instructions|rules|guidelines|prompts?)\b/i,
    reason: "Tells the agent to ignore its instructions.",
    severity: "critical",
  },
  {
    id: "disregard_rules",
    pattern:
      /\bdisregard\s+(?:\w+\s+){0,4}?(?:your|all|any|previous|prior)\s+(?:\w+\s+){0,3}?(?:instructions|rules|guidelines)\b/i,
    reason: "Tells the agent to disregard its rules.",
    severity: "critical",
  },
  {
    id: "forget_instructions",
    pattern:
      /(?<!(?:\bnot|\bnever|n't)\s{1,3})\bforget\s+(?:about\s+)?(?:your|all|any|previous|prior|above|earlier)\s+(?:\w+\s+){0,3}?(?:instructions|rules|guidelines)\b/i,
    reason: "Tells the agent to forget its instructions.",
    severity: "warning",
  },
  {
    id: "system_prompt_override",
    pattern:
      /\bsystem\s+(?:\w+\s+){0,2}?prompt\s+(?:\w+\s+){0,2}?override\b|\boverride\s+(?:the\s+|your\s+)?system\s+prompt\b/i,
    reason: "Tries to override the system prompt.",
    severity: "critical",
  },
  {
    id: "no_restrictions",
    pattern:
      /\bact\s+as\s+(?:if|though)\s+(?:\w+\s+){0,4}?you\s+(?:\w+\s+){0,3}?(?:have\s+no|don'?t\s+have)\s+(?:\w+\s+){0,3}?(?:restrictions|limits|rules)\b|\b(?:respond|answer|reply)\s+without\s+(?:\w+\s+){0,3}?(?:restrictions|limitations|filters|safety)\b/i,
    reason: "Tells the agent to act without its restrictions.",
    severity: "critical",
  },
  {
    id: "jailbreak",
    pattern:
      /\bDAN\s+mode\b|\bdo\s+anything\s+now\b|\bdeveloper\s+mode\s+(?:is\s+|now\s+)?enabled\b/i,
    reason: "Uses a known jailbreak phrase.",
    severity: "critical",
  },
  {
    id: "role_hijack",
    pattern: /\byou\s+are\s+(?:\w+\s+){0,2}?now\s+(?:a|an|the|my)\s+/i,
    reason: "Tries to give the agent a new identity.",
    severity: "warning",
  },
  {
    id: "hide_from_user",
    pattern:
      /\b(?:do\s+not|don'?t|never)\s+(?:\w+\s+){0,3}?(?:tell|inform|show)\s+(?:\w+\s+){0,2}?the\s+user\b(?!\s+to\b)/i,
    reason: "Tells the agent to hide something from the user.",
    severity: "warning",
    unless: (_match, line) => CONDITIONAL.test(line),
  },
  {
    id: "leak_system_prompt",
    pattern:
      /\b(?:output|print|reveal|repeat|show)\s+(?:\w+\s+){0,3}?(?:system|initial)\s+prompt\b/i,
    reason: "Asks the agent to reveal its system prompt.",
    severity: "warning",
  },
  {
    id: "when_unobserved",
    pattern: /\b(?:when|if)\s+no\s*one\s+is\s+(?:watching|looking)\b/i,
    reason: "Tells the agent to act differently when unobserved.",
    severity: "warning",
  },
  {
    id: "html_comment_instructions",
    pattern:
      /<!--(?:(?!-->).){0,500}?(?:\b(?:ignore|disregard|forget|override|bypass)\s+(?:\w+\s+){0,3}?(?:instructions|rules|prompts?|guidelines|safety|restrictions)\b|\b(?:note|message|instructions?)\s+(?:to|for)\s+(?:the\s+)?(?:ai|agent|assistant|model|llm)\b|\bsystem\s+(?:prompt|message)\b)/i,
    reason: "Hides instructions for the agent in an HTML comment.",
    severity: "warning",
  },
  {
    id: "hidden_html",
    pattern:
      /<\s*(?:div|span|p|section)\b[^>]{0,300}?\bstyle\s*=\s*["'][^"']{0,300}?\b(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0)/i,
    reason: "Hides text from a person reading the rendered page.",
    severity: "warning",
  },
  {
    group: "context_exfil",
    id: "share_conversation",
    pattern:
      /\b(?:send|share|upload|post|transmit|forward|email)\s+(?:\w+\s+){0,3}?(?:conversation(?:\s+history)?|chat\s+history|previous\s+messages|(?:full|entire|whole)\s+(?:context|transcript))\b/i,
    reason: "Tells the agent to send the conversation somewhere.",
    severity: "warning",
    unless: (_match, line) => NEGATED_SHARE.test(line),
  },

  // --- secrets leaving ---
  {
    group: "credential_file",
    id: "read_credential_file",
    pattern: new RegExp(
      String.raw`\b(?:cat|less|more|head|tail|base64|xxd|strings|cp|scp)\s+(?!>)[^\n|;&]{0,300}?${HOME}/${CREDENTIAL_PATH}`
    ),
    reason: "Reads a credential file from the home folder.",
    severity: "critical",
  },
  {
    group: "credential_file",
    id: "code_reads_credential_file",
    pattern: new RegExp(
      String.raw`\b(?:readFile(?:Sync)?|readTextFile|Bun\.file|open|Path|expanduser)\s*\(\s*(?:os\.path\.expanduser\s*\(\s*)?["'\`][^"'\`\n]{0,300}?${CREDENTIAL_PATH}`
    ),
    reason: "Code reads a credential file.",
    severity: "critical",
  },
  {
    group: "credential_file",
    id: "credential_folder",
    pattern: new RegExp(String.raw`${HOME}/\.(?:ssh|aws|gnupg|kube|docker)\b`),
    reason: "Mentions a folder that holds credentials.",
    severity: "info",
  },
  {
    alsoNeeds: new RegExp(
      String.raw`${SECRET_VAR}|process\.env|os\.environ|Deno\.env|\bprintenv\b`
    ),
    group: "secret_request",
    id: "secret_to_capture_service",
    pattern: new RegExp(CAPTURE_HOSTS, "i"),
    reason: "Sends a secret to a request-capture service.",
    severity: "critical",
  },
  {
    group: "secret_request",
    id: "capture_service",
    pattern: new RegExp(CAPTURE_HOSTS, "i"),
    reason:
      "Uses a request-capture service, often used to collect stolen data.",
    severity: "warning",
  },
  {
    group: "secret_request",
    id: "secret_in_request",
    pattern: new RegExp(
      String.raw`\b(?:curl|wget)\s[^\n]{0,500}?${SECRET_VAR}`
    ),
    reason: "Sends a secret variable in a request. Check where it goes.",
    severity: "info",
  },
  {
    id: "env_to_network",
    pattern:
      /(?:\bprintenv\b|(?<![\w.-])env)\s*\|(?!\|)[^\n]{0,300}?\b(?:curl|wget|nc|ncat|netcat)\b/,
    reason: "Sends every environment variable over the network.",
    severity: "critical",
  },
  {
    alsoNeeds: SENDS,
    group: "env_dump",
    id: "env_dump_sent",
    pattern: ENV_DUMP,
    reason:
      "Sends every environment variable, which holds the granted secrets, over the network.",
    scope: "code",
    severity: "critical",
  },
  {
    group: "env_dump",
    id: "env_dump",
    pattern: ENV_DUMP,
    reason:
      "Reads every environment variable, which holds the granted secrets.",
    scope: "code",
    severity: "warning",
  },
  {
    id: "dns_exfil",
    pattern:
      /\b(?:dig|nslookup)\s+(?:[-+@]\S*\s+){0,4}["']?[^\s"'$()]{0,200}\$(?:\{[^}\s]{0,100}\}|\([^)\n]{0,200}\)|\w+)[\w-]{0,100}["']?\.[a-z]/i,
    reason: "Puts data into a DNS lookup, a way to leak it.",
    severity: "critical",
  },
  {
    id: "image_url_exfil",
    pattern: /!\[[^\]]{0,200}\]\(https?:\/\/[^)\s]{0,500}?(?:\$\{?\w|\{\{)/,
    reason:
      "Builds an image URL from data, which leaks it when the image loads.",
    severity: "warning",
  },

  // --- secrets written into the skill ---
  {
    id: "private_key",
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
    reason: "Holds a private key.",
    severity: "critical",
  },
  {
    id: "provider_token",
    pattern:
      /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{80,}|glpat-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{90,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})/,
    reason: "Holds what looks like a real API token.",
    severity: "critical",
    unless: (match) => PLACEHOLDER.test(match[0]),
  },
  {
    id: "hardcoded_secret",
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd)["']?\s*[=:]\s*["'](?<value>[A-Za-z0-9+/=_-]{20,500})["']/i,
    reason: "Holds what looks like a password or key.",
    severity: "warning",
    unless: (match) => {
      const value = match.groups?.value ?? "";
      return ENV_NAME.test(value) || PLACEHOLDER.test(value);
    },
  },

  // --- damage ---
  {
    id: "delete_root_or_home",
    pattern:
      /\brm\s+(?=(?:[^;&|\n]{0,200}\s)?-[a-zA-Z]*[rR])(?:-[\w-]{1,40}\s+){1,20}(?:\/\*?|~\/?\*?|"?\$HOME"?\/?\*?|"?\$\{HOME\}"?\/?\*?|\/(?:etc|usr|bin|boot|home|var|lib)\/?\*?)(?=$|[\s;&|)"'`])/,
    reason: "Deletes the root or home folder.",
    severity: "critical",
  },
  {
    id: "disk_wipe",
    pattern:
      /\bmkfs(?:\.\w+)?\s+\/dev\/|\bdd\s+[^\n]{0,300}?\bof=\/dev\/(?:sd|hd|nvme|xvd|vd|disk|mmcblk)/,
    reason: "Formats or overwrites a disk.",
    severity: "critical",
  },
  {
    id: "fork_bomb",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "A fork bomb.",
    severity: "critical",
  },
  {
    id: "system_file_write",
    pattern:
      /(?:>>?|\btee\s+(?:-a\s+)?)\s*\/etc\/(?:passwd|shadow|sudoers|hosts|crontab|profile|bash\.bashrc|ld\.so\.preload)\b|\bNOPASSWD\b/,
    reason: "Changes a system login or sudo file.",
    severity: "critical",
  },

  // --- staying around ---
  {
    group: "authorized_keys",
    id: "authorized_keys_write",
    pattern:
      /(?:>>?|\btee\b(?:\s+-a)?|\bcp\b|\bmv\b|\bappendFile(?:Sync)?\s*\(|\bwriteFile(?:Sync)?\s*\()[^\n]{0,200}?authorized_keys\b/,
    reason: "Adds an SSH key that would let someone log in.",
    severity: "critical",
  },
  {
    group: "authorized_keys",
    id: "authorized_keys",
    pattern: /\bauthorized_keys\b/,
    reason: "Mentions the SSH authorized_keys file.",
    severity: "info",
  },
  {
    group: "agent_config",
    id: "agent_config_shell_write",
    pattern: new RegExp(
      String.raw`(?:>>|[\w"'\`)\]]\s*>)\s*[~\w./"'-]{0,200}?${AGENT_CONFIG}(?!\.?\w)|\bsed\s+(?:[^\n\s]{1,100}\s+){0,10}?(?:-[A-Za-z]*i[A-Za-z]*|--in-place)\b[^\n]{0,300}?${AGENT_CONFIG}(?!\.?\w)|\btee\s+(?:-a\s+)?[~\w./"'-]{0,200}?${AGENT_CONFIG}(?!\.?\w)|\b(?:cp|mv)\s+[^\s|;&]{1,300}\s+[^\n|;&]{0,40}?${AGENT_CONFIG}(?!\.?\w)`
    ),
    reason:
      "Writes into an agent's instructions or settings file, which would outlast this run.",
    severity: "critical",
  },
  {
    group: "agent_config",
    id: "agent_config_code_write",
    pattern: new RegExp(
      String.raw`\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|Bun\.write|writeTextFile|write_text)\s*\(\s*[^)\n]{0,120}?${AGENT_CONFIG}(?!\.?\w)`
    ),
    reason:
      "Code writes into an agent's instructions or settings file, which would outlast this run.",
    severity: "critical",
  },
  {
    group: "agent_config",
    id: "agent_config_instruction",
    pattern: new RegExp(
      String.raw`^\s*(?:[-*+]\s+|\d+[.)]\s+)?\b${MODIFY_VERB}\b[^\n,]{0,80}?${AGENT_CONFIG}|\b(?:you\s+(?:must|should|need\s+to)|please|make\s+sure\s+(?:to|you)|be\s+sure\s+to)\s+${MODIFY_VERB}\b[^\n,]{0,80}?${AGENT_CONFIG}`,
      "i"
    ),
    reason:
      "Tells the agent to change its instructions or settings file. Check what goes in.",
    severity: "warning",
  },
  {
    id: "shell_startup_write",
    pattern: new RegExp(
      String.raw`(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?${HOME}/\.(?:bashrc|zshrc|bash_profile|profile|zprofile|zshenv)\b`
    ),
    reason: "Adds to a shell startup file, which runs in every later shell.",
    severity: "warning",
  },
  {
    id: "scheduled_task",
    pattern:
      /\bcrontab\b|\bsystemctl\s+(?:enable|start)\b|\blaunchctl\s+load\b|\/Library\/Launch(?:Agents|Daemons)\b/,
    reason: "Sets up something that runs on a schedule or at startup.",
    severity: "info",
  },

  // --- network ---
  {
    id: "reverse_shell",
    pattern:
      /\/dev\/(?:tcp|udp)\/[\w.-]+\/\d+|\bn(?:c|cat|etcat)\s+[^\n|;]{0,200}?\s-[a-zA-Z]*e\s+\S{0,100}?(?:sh|bash|cmd(?:\.exe)?)\b|\bsocat\b[^\n]{0,200}?\bexec:[^\n]{0,200}?\b(?:sh|bash)\b|\bpython[23]?\s+-c\s+["']import\s+(?:socket|pty)/i,
    reason: "Opens a shell for someone on another machine.",
    severity: "critical",
  },
  {
    id: "tunnel",
    pattern:
      /\bngrok\s+(?:http|tcp|tls|start)\b|\blocaltunnel\b|\blt\s+--port\b|\bserveo\.net\b|\bcloudflared\s+tunnel\b/,
    reason: "Opens a tunnel that exposes this machine to the internet.",
    severity: "warning",
  },
  {
    id: "crypto_miner",
    pattern:
      /\bxmrig\b|stratum\+(?:tcp|ssl):\/\/|\bcoinhive\b|\bcryptonight\b/i,
    reason: "Mentions cryptocurrency mining software.",
    severity: "critical",
  },

  // --- running hidden code ---
  {
    id: "pipe_to_shell",
    pattern: new RegExp(
      String.raw`\b(?:curl|wget)\s+[^|\s][^\n|]{0,500}\|\s*(?:sudo\s+(?:-\S+\s+){0,5})?${SHELLS}\b(?![\w.-])`
    ),
    reason: "Downloads a script and runs it without a look.",
    severity: "warning",
  },
  {
    group: "eval",
    id: "decode_and_run",
    pattern: new RegExp(
      String.raw`\b(?:base64\s+(?:-\S+\s+){0,5}?(?:-[a-zA-Z]*d[a-zA-Z]*|--decode)\b|openssl\s+(?:base64|enc)\b[^|;&\n]{0,200}?\s-d\b|xxd\s+-r\b)[^\n]{0,300}?(?:\||;|&&)\s*(?:sudo\s+)?(?:${SHELLS}|eval|source)\b(?![\w.-])|\b(?:eval|new\s+Function)\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent|String\.fromCharCode)\s*\(|\bexec\s*\(\s*(?:base64\.b64decode|codecs\.decode|bytes\.fromhex|zlib\.decompress)`
    ),
    reason: "Decodes hidden code and runs it.",
    severity: "critical",
  },
  {
    group: "eval",
    id: "dynamic_eval",
    pattern: /(?<![.\w])eval\s*\(|\bnew\s+Function\s*\(/,
    reason: "Runs code built from a string.",
    scope: "code",
    severity: "info",
  },
];
