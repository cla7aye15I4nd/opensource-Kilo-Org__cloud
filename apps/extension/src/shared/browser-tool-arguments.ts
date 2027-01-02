import { z } from 'zod';

/** One entry of a `browser_drop`'s `paths`: a local file the page may read, so never an empty string. */
export const dropPathsSchema = z.array(z.string().min(1));

/** A `browser_drop`'s `target`: the ref or selector the files are dropped onto, never an empty string. */
export const dropTargetSchema = z.string().min(1);

/**
 * The arguments `browser_webmcp_call` takes: a tool name and its params. Strict,
 * because a key this tool has no room for — the vendored contract's `frame` — is
 * refused here rather than dropped by a handler that reads the keys it knows.
 */
export const webMcpCallArgumentsSchema = z.strictObject({
  name: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

export const CONSOLE_LEVELS = ['error', 'warning', 'info', 'debug'] as const;
export type ConsoleLevel = (typeof CONSOLE_LEVELS)[number];

export const NETWORK_REQUEST_PARTS = [
  'request-headers',
  'request-body',
  'response-headers',
  'response-body',
] as const;
export type NetworkRequestPart = (typeof NETWORK_REQUEST_PARTS)[number];

export const FILL_FORM_FIELD_TYPES = [
  'textbox',
  'checkbox',
  'radio',
  'combobox',
  'slider',
] as const;

export const browserModifierSchema = z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift']);

export const browserSnapshotArgumentsSchema = z.object({
  boxes: z.boolean().optional(),
  depth: z.number().optional(),
  filename: z.string().optional(),
  target: z.string().optional(),
});

export const browserFindArgumentsSchema = z.object({
  regex: z.string().optional(),
  text: z.string().optional(),
});

export const browserTakeScreenshotArgumentsSchema = z.object({
  element: z.string().optional(),
  filename: z.string().optional(),
  fullPage: z.boolean().optional(),
  scale: z.enum(['css', 'device']).optional(),
  target: z.string().optional(),
  type: z.enum(['png', 'jpeg', 'webp']).optional(),
});

export const browserWaitForArgumentsSchema = z.object({
  text: z.string().optional(),
  textGone: z.string().optional(),
  time: z.number().optional(),
});

export const browserConsoleMessagesArgumentsSchema = z.object({
  all: z.boolean().optional(),
  filename: z.string().optional(),
  level: z.enum(CONSOLE_LEVELS).optional(),
});

export const browserNetworkRequestsArgumentsSchema = z.object({
  filename: z.string().optional(),
  filter: z.string().optional(),
  static: z.boolean().optional(),
});

export const browserNetworkRequestArgumentsSchema = z.object({
  filename: z.string().optional(),
  index: z.number().int().optional(),
  number: z.number().int().optional(),
  part: z.enum(NETWORK_REQUEST_PARTS).optional(),
  requestId: z.string().optional(),
});

export const browserHoverArgumentsSchema = z.object({
  element: z.string().optional(),
  target: z.string().min(1),
});

export const browserEvaluateArgumentsSchema = z.object({
  element: z.string().optional(),
  filename: z.string().optional(),
  function: z.string().min(1),
  target: z.string().optional(),
});

export const browserClickArgumentsSchema = z.object({
  button: z.enum(['left', 'right', 'middle']).optional(),
  doubleClick: z.boolean().optional(),
  element: z.string().optional(),
  modifiers: z.array(browserModifierSchema).optional(),
  target: z.string().min(1),
});

export const browserTypeArgumentsSchema = z.object({
  element: z.string().optional(),
  slowly: z.boolean().optional(),
  submit: z.boolean().optional(),
  target: z.string().min(1),
  text: z.string(),
});

export const browserDragArgumentsSchema = z.object({
  endElement: z.string().optional(),
  endTarget: z.string().min(1),
  startElement: z.string().optional(),
  startTarget: z.string().min(1),
});

export const browserDropArgumentsSchema = z.object({
  data: z.record(z.string(), z.string()).optional(),
  element: z.string().optional(),
  paths: dropPathsSchema.optional(),
  target: dropTargetSchema,
});

export const browserFillFormFieldSchema = z.object({
  element: z.string().optional(),
  name: z.string(),
  target: z.string().min(1),
  type: z.enum(FILL_FORM_FIELD_TYPES),
  value: z.string(),
});

export const browserFillFormArgumentsSchema = z.object({
  fields: z.array(browserFillFormFieldSchema).min(1),
});

export const browserSelectOptionArgumentsSchema = z.object({
  element: z.string().optional(),
  target: z.string().min(1),
  values: z.array(z.string()).min(1),
});

export const browserPressKeyArgumentsSchema = z.object({ key: z.string().min(1) });

export const browserNavigateArgumentsSchema = z.object({ url: z.string().min(1) });

export const browserResizeArgumentsSchema = z.object({ height: z.number(), width: z.number() });

export const browserHandleDialogArgumentsSchema = z.object({
  accept: z.boolean(),
  promptText: z.string().optional(),
});
