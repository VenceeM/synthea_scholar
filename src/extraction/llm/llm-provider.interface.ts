export interface LlmProvider {
  complete(systemPrompt: string, userMessage: string): Promise<string>;
}
