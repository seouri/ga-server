import { describe, expect, it } from 'vitest';
import { checkTypes } from '../src/smart/actions.ts';

describe('checkTypes', () => {
  // The sync summary lists Medication (fetched with the prescriptions that reference it), so people copy it into --enable.
  it('drops Medication, which comes with MedicationRequest', () => {
    expect(checkTypes(['Condition', 'Medication', 'MedicationRequest'])).toEqual(['Condition', 'MedicationRequest']);
  });
  it('refuses Medication alone and says how it is fetched', () => {
    expect(() => checkTypes(['Medication'])).toThrow(/Medication comes with MedicationRequest/);
  });
});
