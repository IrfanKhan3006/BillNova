/**
 * The words a business sees for the people it bills.
 *
 * A clinic bills patients, not buyers, so every tenant-facing screen reads its
 * nouns from here instead of hardcoding "Customer". Super Admin screens are
 * deliberately left alone: the platform owner looks across all businesses, so
 * one shared vocabulary is clearer there.
 */

export type BusinessType =
  | 'RETAIL'
  | 'SERVICES_TRAVEL'
  | 'WHOLESALE'
  | 'MANUFACTURING'
  | 'SERVICES_GENERAL'
  | 'SALOON'
  | 'CLINIC'
  | (string & {});

export interface PartyLabels {
  /** "Customer" / "Patient" */
  party: string;
  /** "Customers" / "Patients" */
  partyPlural: string;
  /** Upper-case for table headers and print: "CUSTOMER" / "PATIENT" */
  partyUpper: string;
  /** The print heading over the billed party's details. */
  billTo: string;
  /** "Add Customer" / "Add Patient" */
  addParty: string;
  /** "Select Customer" / "Select Patient" */
  selectParty: string;
  /** "No customers yet." / "No patients yet." — sentence case, mid-sentence. */
  partyLower: string;
  /** The line-item column: "Particulars" / "Treatment". */
  lineItem: string;
  /** True only for clinics, which also get the consultation fields. */
  isClinic: boolean;
}

const CUSTOMER: PartyLabels = {
  party: 'Customer',
  partyPlural: 'Customers',
  partyUpper: 'CUSTOMER',
  billTo: 'BILL TO (BUYER)',
  addParty: 'Add Customer',
  selectParty: 'Select Customer',
  partyLower: 'customer',
  lineItem: 'Particulars',
  isClinic: false,
};

const PATIENT: PartyLabels = {
  party: 'Patient',
  partyPlural: 'Patients',
  partyUpper: 'PATIENT',
  billTo: 'PATIENT DETAILS',
  addParty: 'Add Patient',
  selectParty: 'Select Patient',
  partyLower: 'patient',
  lineItem: 'Treatment',
  isClinic: true,
};

/** True when this business bills patients. */
export function isClinic(
  tenant?: { businessType?: string | null } | null,
): boolean {
  return tenant?.businessType === 'CLINIC';
}

/** The noun set for a tenant. Falls back to "Customer" for every other type. */
export function partyLabels(
  tenant?: { businessType?: string | null } | null,
): PartyLabels {
  return isClinic(tenant) ? PATIENT : CUSTOMER;
}

/** Gender options offered on a patient record. */
export const GENDER_OPTIONS = [
  { value: 'MALE', label: 'Male' },
  { value: 'FEMALE', label: 'Female' },
  { value: 'OTHER', label: 'Other' },
] as const;

/** "32 yrs · Female" — the one-line patient summary used on bills and lists. */
export function patientSummary(
  person?: { age?: number | null; gender?: string | null } | null,
): string {
  if (!person) return '';
  const bits: string[] = [];
  if (typeof person.age === 'number' && person.age > 0) {
    bits.push(`${person.age} yrs`);
  }
  const gender = GENDER_OPTIONS.find((g) => g.value === person.gender);
  if (gender) bits.push(gender.label);
  return bits.join(' · ');
}
