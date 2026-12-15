import { describe, expect, it } from 'vitest';
import { checkTypes } from '../src/smart/actions.ts';

describe('checkTypes', () => {
  // The sync summary lists Medication (fetched with the prescriptions that reference it), so people copy it into --enable.
  it('drops Medication, which comes with MedicationRequest', () => {
    expect(checkTypes(['Condition', 'Medication', 'MedicationRequest'])).toEqual(['Condition', 'MedicationRequest']);
  });
  it('refuses Medication without a medication list, alone or mixed, and says how it is fetched', () => {
    expect(() => checkTypes(['Medication'])).toThrow(/Medication comes with the medication lists/);
    expect(() => checkTypes(['Condition', 'Medication'])).toThrow(/Medication comes with the medication lists/);
  });
  it('drops Medication next to any medication list, not only MedicationRequest', () => {
    expect(checkTypes(['MedicationStatement', 'Medication'])).toEqual(['MedicationStatement']);
  });
});
