/** Text of a page is data about a user too: an address and what looks like a key say nothing about a locator. */
const PERSONAL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b(?:sk|pk|ghp|gho|xox[a-z]|AKIA|eyJ)[-_A-Za-z0-9]{8,}[\w.-]*|\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g;

export const maskPersonal = (s: string): string => s.replace(PERSONAL, "[masked]");
