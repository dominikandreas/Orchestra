/**
 * Shared tool-schema helpers (Phase 3, M2).
 *
 * Runtime module — server-side consumers only (web must not import this; it pulls in
 * zod + typebox). Types-only wire DTOs live in `src/shared/api-types.ts`.
 *
 * Problem this solves: agent tools historically carried TWO parallel definitions of the
 * same parameter shape — a hand-written TypeBox `Type.Object(...)` for the model-facing
 * JSON projection and a separate Zod schema for runtime parsing. The two could drift.
 *
 * `zodToTypeBox` derives the model-facing projection from a single Zod schema. It covers
 * exactly the closed kind set used by the existing tool schemas (verified against
 * zod 4.6.7 internals): string, number, boolean, any, literal, enum, union, array,
 * optional, nullable, default, object, record. Unsupported constructs THROW at module call time (fail fast,
 * never silently degrade the projection).
 *
 * Raw `z.toJSONSchema()` is deliberately NOT used: zod 4.6.7 diverges from TypeBox 1.x
 * JSON (adds `$schema`, adds `additionalProperties: false`, emits `type` arrays, uses
 * `propertyNames` instead of `patternProperties`), which would change what models see.
 *
 * `defineZodTool` is the unified factory for full ToolDefinition-compatible tools:
 * label defaults to `name.replaceAll('_', ' ')` (matching the workspace-tools `tool()`
 * factory), and `parameters` is derived via `zodToTypeBox`.
 */
import { Type, type TSchema } from 'typebox';
import type { z } from 'zod';

type ZodDef = { type: string; [key: string]: unknown };

function defOf(schema: z.ZodType): ZodDef {
  const def = (schema as unknown as { _zod?: { def?: ZodDef } })._zod?.def;
  if (!def || typeof def.type !== 'string') {
    throw Error('zodToTypeBox: expected a Zod schema (missing internal _zod.def)');
  }
  return def;
}

function unsupported(kind: string): Error {
  return Error(
    `zodToTypeBox: unsupported Zod schema kind "${kind}"; extend zodToTypeBox or use a TypeBox schema directly`
  );
}

/**
 * Derive a TypeBox TSchema from a Zod schema. The JSON projection
 * (`JSON.parse(JSON.stringify(result))`, which is what pi-ai's `toToolDeclaration`
 * sends to the model) is byte-identical to the hand-written TypeBox equivalents
 * already used by the agent tools.
 */
export function zodToTypeBox(schema: z.ZodType): TSchema {
  const def = defOf(schema);
  switch (def.type) {
    case 'string':
      return Type.String();
    case 'number':
      return Type.Number();
    case 'boolean':
      return Type.Boolean();
    case 'any':
      return Type.Any();
    case 'literal': {
      const values = def.values as unknown[];
      if (values.length !== 1) {
        throw Error(`zodToTypeBox: literal schema with ${values.length} values is not supported; use z.union of z.literal`);
      }
      return Type.Literal(values[0] as string);
    }
    case 'enum': {
      // z.enum(...) keeps declaration order in `entries` (a value→value map).
      const entries = def.entries as Record<string, unknown>;
      return Type.Union(Object.values(entries).map((value) => Type.Literal(value as string)));
    }
    case 'union':
      return Type.Union((def.options as z.ZodType[]).map((option) => zodToTypeBox(option)));
    case 'array':
      return Type.Array(zodToTypeBox(def.element as z.ZodType));
    case 'optional':
      return Type.Optional(zodToTypeBox(def.innerType as z.ZodType));
    case 'nullable':
      return Type.Union([zodToTypeBox(def.innerType as z.ZodType), Type.Null()]);
    case 'default':
      // `.default(x)` is parse-time only: the legacy hand-written projections it replaces
      // never emitted a `default` keyword, so the inner type is projected as-is. Inside an
      // object the field is optional-at-parse-time, so the object case wraps it as Type.Optional.
      return zodToTypeBox(def.innerType as z.ZodType);
    case 'object': {
      const shape = def.shape as Record<string, z.ZodType>;
      const properties: Record<string, TSchema> = {};
      for (const [key, value] of Object.entries(shape)) {
        const valueDef = (value as unknown as { _zod?: { def?: ZodDef } })._zod?.def;
        const innerDef = (valueDef?.innerType as unknown as { _zod?: { def?: ZodDef } } | undefined)?._zod?.def;
        if (valueDef?.type === 'nullable' && (innerDef?.type === 'optional' || innerDef?.type === 'default')) {
          properties[key] = Type.Optional(
            Type.Union([zodToTypeBox(innerDef.innerType as z.ZodType), Type.Null()])
          );
        } else {
          properties[key] =
            valueDef?.type === 'optional' || valueDef?.type === 'default'
              ? Type.Optional(zodToTypeBox(value))
              : zodToTypeBox(value);
        }
      }
      return Type.Object(properties);
    }
    case 'record': {
      const keyDef = defOf(def.keyType as z.ZodType);
      if (keyDef.type !== 'string') {
        throw unsupported(keyDef.type);
      }
      return Type.Record(Type.String(), zodToTypeBox(def.valueType as z.ZodType));
    }
    default:
      throw unsupported(def.type);
  }
}

/** pi-coding-agent `ToolDefinition`-compatible shape (structural; keeps this module dependency-free). */
export interface ZodToolDefinition<TArgs = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
  execute: (
    toolCallId: string,
    args: TArgs,
    signal?: AbortSignal,
    onUpdate?: unknown
  ) => unknown | Promise<unknown>;
}

export interface ZodToolSpec<T extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  label?: string;
  parameters: T;
  execute: (
    toolCallId: string,
    args: z.infer<T>,
    signal?: AbortSignal,
    onUpdate?: unknown
  ) => unknown | Promise<unknown>;
}

/**
 * Unified tool factory: a single Zod schema is the source of truth for BOTH the
 * model-facing projection (derived, byte-identical to the old hand-written TypeBox)
 * and runtime parsing (`spec.parameters.parse(args)` inside `execute`).
 * `label` defaults to `name.replaceAll('_', ' ')`, matching the workspace-tools factory.
 */
export function defineZodTool<T extends z.ZodType>(spec: ZodToolSpec<T>): ZodToolDefinition<z.infer<T>> {
  return {
    name: spec.name,
    label: spec.label ?? spec.name.replaceAll('_', ' '),
    description: spec.description,
    parameters: zodToTypeBox(spec.parameters),
    execute: spec.execute
  };
}
