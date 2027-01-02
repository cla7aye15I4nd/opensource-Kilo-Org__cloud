import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BROWSER_TOOL_CONTRACT } from './browser-tool-contract';
import {
  browserClickArgumentsSchema,
  browserConsoleMessagesArgumentsSchema,
  browserDragArgumentsSchema,
  browserDropArgumentsSchema,
  browserEvaluateArgumentsSchema,
  browserFillFormArgumentsSchema,
  browserFindArgumentsSchema,
  browserHandleDialogArgumentsSchema,
  browserHoverArgumentsSchema,
  browserNavigateArgumentsSchema,
  browserNetworkRequestArgumentsSchema,
  browserNetworkRequestsArgumentsSchema,
  browserPressKeyArgumentsSchema,
  browserResizeArgumentsSchema,
  browserSelectOptionArgumentsSchema,
  browserSnapshotArgumentsSchema,
  browserTakeScreenshotArgumentsSchema,
  browserTypeArgumentsSchema,
  browserWaitForArgumentsSchema,
  FILL_FORM_FIELD_TYPES,
  NETWORK_REQUEST_PARTS,
} from './browser-tool-arguments';

const contractEntry = (name: string) => {
  const entry = BROWSER_TOOL_CONTRACT.find(candidate => candidate.name === name);

  if (entry === undefined) {
    throw new Error(`Missing contract entry for ${name}.`);
  }

  return entry;
};

const schemaProperties = (schema: z.ZodType): string[] => {
  const json = z.toJSONSchema(schema, { io: 'input' });

  return Object.keys((json as { properties?: Record<string, unknown> }).properties ?? {});
};

const contractProperty = (name: string, property: string): unknown =>
  contractEntry(name).inputSchema.properties[property];

const contractEnum = (name: string, property: string): readonly string[] => {
  const parsed = z
    .object({ enum: z.array(z.string()) })
    .safeParse(contractProperty(name, property));

  if (!parsed.success) {
    throw new Error(`Missing enum on ${name}.${property}.`);
  }

  return parsed.data.enum;
};

const contractFillFormFieldTypes = (): readonly string[] => {
  const parsed = z
    .object({
      items: z.object({
        properties: z.object({ type: z.object({ enum: z.array(z.string()) }) }),
      }),
    })
    .safeParse(contractProperty('browser_fill_form', 'fields'));

  if (!parsed.success) {
    throw new Error('Missing fill-form field type enum.');
  }

  return parsed.data.items.properties.type.enum;
};

const SHARED_TOOL_SCHEMAS: readonly [string, z.ZodType][] = [
  ['browser_click', browserClickArgumentsSchema],
  ['browser_console_messages', browserConsoleMessagesArgumentsSchema],
  ['browser_drag', browserDragArgumentsSchema],
  ['browser_drop', browserDropArgumentsSchema],
  ['browser_evaluate', browserEvaluateArgumentsSchema],
  ['browser_fill_form', browserFillFormArgumentsSchema],
  ['browser_find', browserFindArgumentsSchema],
  ['browser_handle_dialog', browserHandleDialogArgumentsSchema],
  ['browser_hover', browserHoverArgumentsSchema],
  ['browser_navigate', browserNavigateArgumentsSchema],
  ['browser_network_request', browserNetworkRequestArgumentsSchema],
  ['browser_network_requests', browserNetworkRequestsArgumentsSchema],
  ['browser_press_key', browserPressKeyArgumentsSchema],
  ['browser_resize', browserResizeArgumentsSchema],
  ['browser_select_option', browserSelectOptionArgumentsSchema],
  ['browser_snapshot', browserSnapshotArgumentsSchema],
  ['browser_take_screenshot', browserTakeScreenshotArgumentsSchema],
  ['browser_type', browserTypeArgumentsSchema],
  ['browser_wait_for', browserWaitForArgumentsSchema],
];

describe('shared browser tool argument schemas', () => {
  it('include every generated contract property for every shared tool', () => {
    for (const [name, schema] of SHARED_TOOL_SCHEMAS) {
      const contractProperties = Object.keys(contractEntry(name).inputSchema.properties);
      const properties = schemaProperties(schema);

      for (const property of contractProperties) {
        expect(properties, `${name} is missing ${property}`).toContain(property);
      }
    }
  });

  it('preserves screenshot element, scale, and image type properties', () => {
    const parsed = browserTakeScreenshotArgumentsSchema.parse({
      element: 'Submit button',
      scale: 'device',
      type: 'webp',
    });

    expect(parsed).toStrictEqual({
      element: 'Submit button',
      scale: 'device',
      type: 'webp',
    });
    expect(browserTakeScreenshotArgumentsSchema.safeParse({ scale: 'print' }).success).toBe(false);
  });

  it('accepts both network request index and legacy number aliases with contract parts', () => {
    const parsed = browserNetworkRequestArgumentsSchema.parse({
      filename: 'requests.txt',
      index: 2,
      number: 1,
      part: 'response-body',
      requestId: 'request-1',
    });

    expect(parsed).toStrictEqual({
      filename: 'requests.txt',
      index: 2,
      number: 1,
      part: 'response-body',
      requestId: 'request-1',
    });
    expect(NETWORK_REQUEST_PARTS).toStrictEqual(contractEnum('browser_network_request', 'part'));
    for (const part of NETWORK_REQUEST_PARTS) {
      expect(browserNetworkRequestArgumentsSchema.safeParse({ part }).success).toBe(true);
    }
    expect(browserNetworkRequestArgumentsSchema.safeParse({ part: 'body' }).success).toBe(false);
  });

  it('accepts only text and regex for find and strips non-contract arguments', () => {
    const parsed = browserFindArgumentsSchema.parse({
      depth: 2,
      target: '#missing',
      text: 'needle',
    });

    expect(parsed).toStrictEqual({ text: 'needle' });
    expect(schemaProperties(browserFindArgumentsSchema).toSorted()).toStrictEqual([
      'regex',
      'text',
    ]);
  });

  it('accepts console filename, contract fill-form field types, and string values', () => {
    expect(browserConsoleMessagesArgumentsSchema.parse({ filename: 'console.txt' })).toStrictEqual({
      filename: 'console.txt',
    });

    expect(FILL_FORM_FIELD_TYPES).toStrictEqual(contractFillFormFieldTypes());
    for (const type of FILL_FORM_FIELD_TYPES) {
      expect(
        browserFillFormArgumentsSchema.safeParse({
          fields: [{ name: 'Field', target: 'e1', type, value: 'true' }],
        }).success
      ).toBe(true);
    }
    expect(
      browserFillFormArgumentsSchema.safeParse({
        fields: [{ name: 'Field', target: 'e1', type: 'text', value: 'x' }],
      }).success
    ).toBe(false);
    expect(
      browserFillFormArgumentsSchema.safeParse({
        fields: [{ name: 'Field', target: 'e1', type: 'textbox', value: 42 }],
      }).success
    ).toBe(false);
  });
});
