import { expect } from 'bun:test';
import type { ObservedSwiftAiTraffic } from './native-swift-ai-live-host-fixture.ts';

/**
 * Verifies the live wire frames captured from the Swift `PyricAITests`
 * subprocess for tools, Schema DSL, function calling, unary config,
 * thinking config, and multimodal part round-trips.
 */
export function assertSwiftAiWirePayloads(traffic: ObservedSwiftAiTraffic): void {
  // Built-in tools, RetrievalConfig, ImageConfig, Schema DSL, and FunctionCallingConfig
  const builtInToolsUnary = traffic.unaryRequests.find((req) => {
    const tools = req.tools as Array<Record<string, unknown>> | undefined;
    return Array.isArray(tools) && tools.some((t) => 'googleSearch' in t && t.googleSearch !== undefined);
  });
  expect(builtInToolsUnary).toBeDefined();
  const builtInToolsList = builtInToolsUnary?.tools as Array<Record<string, unknown>> | undefined;
  expect(builtInToolsList?.some((t) => 'codeExecution' in t)).toBe(true);
  const observedToolCfg = builtInToolsUnary?.toolConfig as
    | { retrievalConfig?: { latLng?: { latitude?: number; longitude?: number }; languageCode?: string } }
    | undefined;
  expect(observedToolCfg?.retrievalConfig?.latLng).toEqual({
    latitude: 35.6762,
    longitude: 139.6503,
  });
  expect(observedToolCfg?.retrievalConfig?.languageCode).toBe('en-US');
  const observedGenCfg = builtInToolsUnary?.generationConfig as
    | { imageConfig?: { aspectRatio?: string; imageSize?: string } }
    | undefined;
  expect(observedGenCfg?.imageConfig).toEqual({ aspectRatio: '16:9', imageSize: '1K' });

  const builtInToolsStream = traffic.streamRequests.find((req) => {
    const tools = req.tools as Array<Record<string, unknown>> | undefined;
    return Array.isArray(tools) && tools.some((t) => 'googleSearch' in t) && tools.some((t) => 'codeExecution' in t);
  });
  expect(builtInToolsStream).toBeDefined();

  const fullSchemaReq = traffic.unaryRequests.find((req) => {
    const gen = req.generationConfig as
      | { responseMimeType?: string; responseSchema?: { propertyOrdering?: string[] } }
      | undefined;
    return gen?.responseMimeType === 'application/json' && Array.isArray(gen.responseSchema?.propertyOrdering);
  });
  expect(fullSchemaReq).toBeDefined();

  const forcedAnyReq = traffic.unaryRequests.find((req) => {
    const fnCfg = (req.toolConfig as { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } } | undefined)
      ?.functionCallingConfig;
    return fnCfg?.mode === 'ANY' && fnCfg.allowedFunctionNames?.includes('lookupItem') === true;
  });
  expect(forcedAnyReq).toBeDefined();

  const noneModeReq = traffic.unaryRequests.find((req) => {
    const fnCfg = (req.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)
      ?.functionCallingConfig;
    return fnCfg?.mode === 'NONE';
  });
  expect(noneModeReq).toBeDefined();

  const hasFnResponseWithId = traffic.unaryRequests.some((req) => {
    const contents = req.contents as Array<{ parts?: Array<{ functionResponse?: { id?: string } }> }> | undefined;
    return (
      Array.isArray(contents) &&
      contents.some(
        (turn) => Array.isArray(turn.parts) && turn.parts.some((p) => p.functionResponse?.id === 'call-item-1'),
      )
    );
  });
  expect(hasFnResponseWithId).toBe(true);

  // Unary GenerationConfig, SafetySetting, and roleless systemInstruction from Swift
  const fullUnaryConfigReq = traffic.unaryRequests.find((req) => {
    const gen = req.generationConfig as { candidateCount?: number; stopSequences?: string[] } | undefined;
    return gen?.candidateCount === 1 && gen.stopSequences?.includes('END_TOKEN') === true;
  });
  expect(fullUnaryConfigReq).toBeDefined();
  const sysInstruction = fullUnaryConfigReq?.systemInstruction as Record<string, unknown> | undefined;
  expect(sysInstruction).toBeDefined();
  expect('role' in (sysInstruction ?? {})).toBe(false);
  const safetyList = fullUnaryConfigReq?.safetySettings as
    | Array<{ category?: string; threshold?: string; method?: string }>
    | undefined;
  expect(safetyList).toEqual([
    {
      category: 'HARM_CATEGORY_HARASSMENT',
      threshold: 'BLOCK_MEDIUM_AND_ABOVE',
      method: 'SEVERITY',
    },
    {
      category: 'HARM_CATEGORY_HATE_SPEECH',
      threshold: 'BLOCK_ONLY_HIGH',
      method: 'PROBABILITY',
    },
  ]);

  // ThinkingConfig variants (thinkingBudget + thinkingLevel) observed on Swift wire frames
  const hasThinkingBudgetReq = traffic.unaryRequests.some((req) => {
    const tc = (req.generationConfig as { thinkingConfig?: { thinkingBudget?: number; includeThoughts?: boolean } } | undefined)
      ?.thinkingConfig;
    return tc?.thinkingBudget === 128 && tc.includeThoughts === true;
  });
  expect(hasThinkingBudgetReq).toBe(true);

  const hasThinkingLevelReq = traffic.unaryRequests.some((req) => {
    const tc = (req.generationConfig as { thinkingConfig?: { thinkingLevel?: string; includeThoughts?: boolean } } | undefined)
      ?.thinkingConfig;
    return tc?.thinkingLevel === 'HIGH' && tc.includeThoughts === true;
  });
  expect(hasThinkingLevelReq).toBe(true);

  // Multimodal parts (inlineData, fileData, executableCode, codeExecutionResult) round-tripped from Swift
  const multimodalReq = traffic.unaryRequests.find((req) => {
    const contents = req.contents as Array<{ parts?: Array<Record<string, unknown>> }> | undefined;
    if (!Array.isArray(contents)) return false;
    const allParts = contents.flatMap((turn) => turn.parts ?? []);
    return (
      allParts.some((p) => 'inlineData' in p) &&
      allParts.some((p) => 'fileData' in p) &&
      allParts.some((p) => 'executableCode' in p) &&
      allParts.some((p) => 'codeExecutionResult' in p)
    );
  });
  expect(multimodalReq).toBeDefined();
}
