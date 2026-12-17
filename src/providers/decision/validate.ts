import type { DecisionAnswer, DecisionQuestion } from '../types.js';

function isUnitInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Validates raw decision answers against the requested question definitions
 * and normalizes them into typed `DecisionAnswer` records.
 */
export function validateDecisionAnswers(
  questions: Record<string, DecisionQuestion>,
  rawAnswers: unknown,
): Record<string, DecisionAnswer> {
  if (typeof rawAnswers !== 'object' || rawAnswers === null || Array.isArray(rawAnswers)) {
    throw new Error('Decision response missing answers object');
  }

  const record = rawAnswers as Record<string, unknown>;
  const validated: Record<string, DecisionAnswer> = {};

  for (const [key, question] of Object.entries(questions)) {
    const raw = record[key];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`Decision response missing answer for question "${key}"`);
    }

    const answerObj = raw as Record<string, unknown>;

    if (question.type === 'noul') {
      if (answerObj.type !== undefined && answerObj.type !== 'noul') {
        throw new Error(
          `Decision answer "${key}" expected type "noul", got "${String(answerObj.type)}"`,
        );
      }
      if (!isUnitInterval(answerObj.noul)) {
        throw new Error(`Decision answer "${key}" has invalid noul score (must be in [0, 1])`);
      }
      validated[key] = { type: 'noul', noul: answerObj.noul };
      continue;
    }

    if (answerObj.type !== undefined && answerObj.type !== 'choice') {
      throw new Error(
        `Decision answer "${key}" expected type "choice", got "${String(answerObj.type)}"`,
      );
    }
    if (
      typeof answerObj.choice !== 'string' ||
      !Object.prototype.hasOwnProperty.call(question.criteria, answerObj.choice)
    ) {
      throw new Error(`Decision answer "${key}" has invalid choice "${String(answerObj.choice)}"`);
    }
    if (!isUnitInterval(answerObj.confidence)) {
      throw new Error(`Decision answer "${key}" has invalid confidence score (must be in [0, 1])`);
    }

    validated[key] = {
      type: 'choice',
      choice: answerObj.choice,
      confidence: answerObj.confidence,
    };
  }

  return validated;
}
