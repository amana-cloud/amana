/**
 * What the backend accepts as an address's first part and as a domain name, checked in the forms
 * (and by the demo, which stands in for the backend) before asking it.
 */

/** A username, group name or alias: lowercase letters, digits, ".", "_" and "-", never two dots in a row. */
export const USERNAME = /^(?!.*\.\.)[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;

/** A domain name: labels of letters, digits and inner hyphens, separated by dots. */
export const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
