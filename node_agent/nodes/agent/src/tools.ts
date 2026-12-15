// The tools the model is handed: one about the agent itself, three about the bus, two about the cache
// of trimmed lines, and one that asks the reader. They travel in the request's own `tools` field — nothing about tools belongs
// in the prompt — and they are the same for every bus, because they are about the bus rather than
// about what happens to be on it.
import type { ToolSpec } from './types.js';
import { RULER_GUIDED_READ } from './guidance.js';

const READ_CACHE_DESCRIPTION = RULER_GUIDED_READ
  ? 'Read the cache of long inputs that were trimmed before they reached you. Without an entry it ' +
    "lists what is held, newest first, with each text's length and its head. With an entry it " +
    'returns pages `start_page ... start_page+num_pages-1` of that text, saying how long the whole entry is ' +
    'and which pages this read covers. Read a long text in order: issue exactly ONE read_cache ' +
    'call per turn (several calls in one turn share the answer budget, so each reply comes back ' +
    'cut short), start at start_page=0, and in the next turn continue from the start_page the previous ' +
    'reply reported. Do not skip pages or read them out of order. For counting, frequency, or ' +
    'all-values questions, read through the end of the entry before answering, and carry an ' +
    'exact running list of every matching value in every reply; do not stop after the first ' +
    'match or answer with only the most recently found value.'
  : 'Read the cache of long inputs that were trimmed before they reached you. Without an entry it ' +
    "lists what is held, newest first, with each text's length and its head. With an entry it " +
    'returns pages `start ... start+length-1` of that text, saying how long the whole entry is, ' +
    'how many pages it holds and whether there are more.';

export const CACHE_TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'read_cache',
      description: READ_CACHE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          entry: { type: 'integer', description: 'the entry number the warning named' },
          start_page: {
            type: 'integer',
            description: 'the first page to read, counting from 0 (optional, default 0)',
          },
          num_pages: {
            type: 'integer',
            description: 'how many pages to read from `start_page` (optional, default 1)',
          },
        },
        required: ['entry'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_cache',
      description:
        'Search one cache entry for a regular expression (RE2 syntax: linear time, so no ' +
        "backreferences or lookaround). Returns each match's character position, the page it is " +
        'on and the matching text with up to `context` characters on each side.',
      parameters: {
        type: 'object',
        properties: {
          entry: { type: 'integer', description: 'the entry number the warning named' },
          pattern: { type: 'string', description: 'the regular expression to search for' },
          context: {
            type: 'integer',
            description: 'characters to include on each side (default 100)',
          },
        },
        required: ['entry', 'pattern'],
      },
    },
  },
];

export const NODE_TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_nodes',
      description:
        'List the nodes on the bus. Call this first, then list_node_tools to see what one can do.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_node_tools',
      description:
        'List the capabilities one node offers: their names, descriptions and argument schemas.',
      parameters: {
        type: 'object',
        properties: {
          node: { type: 'string', description: 'node name, as list_nodes gave it' },
        },
        required: ['node'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_on_node',
      description:
        'Call one capability on one node; fill tool_args from the schema list_node_tools showed.',
      parameters: {
        type: 'object',
        properties: {
          node: { type: 'string', description: 'node name, as list_nodes gave it' },
          tool_name: {
            type: 'string',
            description: "the capability's local name on that node, e.g. exec",
          },
          tool_args: { type: 'object', description: 'the arguments to pass to that capability' },
        },
        required: ['node', 'tool_name', 'tool_args'],
      },
    },
  },
];

/** The one tool whose result comes from a person. */
export const ASK_USER_TOOL: ToolSpec = {
  type: 'function',
  function: {
    name: 'ask_user',
    description:
      "Ask the user a question and wait for their answer, which comes back as this tool's result. Use " +
      "it when the choice is the user's to make and a guess would be worse than asking, e.g. which " +
      'option, which file, whether to go on. Keep it short and answerable.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: "the card's one-line heading, e.g. which file should I edit",
        },
        content: {
          type: 'string',
          description: 'the question itself, in Markdown: the detail the answer needs (optional)',
        },
        selections: {
          type: 'array',
          items: { type: 'string' },
          description: 'the answers to offer as buttons; omit them and the user types one instead',
        },
        input: {
          type: 'string',
          enum: ['button', 'text'],
          description:
            'answer by picking one of the selections (button) or by typing (text); default: button when ' +
            'selections are given, text otherwise',
        },
        timeout_seconds: {
          type: 'number',
          description:
            'how long to wait for the reader, in seconds (default 300); 0 waits with no deadline',
        },
        default: {
          type: 'string',
          description:
            'the answer to carry on with when nobody answers in time: one of the selections or free ' +
            'text (optional). Omit it and a question that times out says only that nobody answered',
        },
      },
      required: ['title'],
    },
  },
};

/** The pair a root agent uses to delegate: a sub-agent has its own transcript and round budget. */
export const SPAWN_TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'create_agent',
      description:
        'Start another agent on the bus under this name. It has its own transcript, its own round ' +
        'budget and the same tools; hand it a turn with run_on_node. Use it to keep a long or noisy ' +
        'side task out of this conversation. The drawing is required: a tab with no icon cannot be ' +
        'told from the others.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "the new agent's name: letters, digits, _ and -" },
          icon: {
            type: 'string',
            description:
              'required: the tab drawing, one <svg>...</svg> of SVG source (8192 bytes at most)',
          },
          provider: {
            type: 'string',
            description:
              "the provider row this agent should use; leave it out to inherit the parent's provider",
          },
        },
        required: ['name', 'icon'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'destroy_agent',
      description:
        'Stop an agent this one created and delete its transcript. Destroying is final: a later ' +
        'create_agent of the same name starts from nothing.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'the agent to stop' } },
        required: ['name'],
      },
    },
  },
];

// order matters

export const TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'read_all_tools',
      description:
        'Return the definitions of every tool this agent can use, including tools omitted from the ' +
        'current request after context was forgotten. Call this when you need to recover a tool name ' +
        'or schema.',
      parameters: { type: 'object', properties: {} },
    },
  },
  ...CACHE_TOOLS,
  ...NODE_TOOLS,
  {
    type: 'function',
    function: {
      name: 'whoami',
      description:
        'Say which agent you are: the name this agent answers to. Calls that name an agent take it - ' +
        "a timer's `agent` argument and `run_on_node`'s `agent` alike - and a sub-agent's name is its " +
        'own, so call this rather than guessing what to put there.',
      parameters: { type: 'object', properties: {} },
    },
  },
];
