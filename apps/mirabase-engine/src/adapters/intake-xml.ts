import { parseXml } from "./dom.js"
export type IntakeXmlElement = {
  readonly localName: string
  readonly textContent: string | null
  readonly children: Iterable<IntakeXmlElement>
  getAttribute(name: string): string | null
  querySelectorAll(selector: string): Iterable<IntakeXmlElement>
}
export type IntakeXmlDocument = Pick<IntakeXmlElement, "querySelectorAll">

/** Only local archive parts are parsed. DTD/entity expansion and external resources are forbidden. */
export function parseIntakeXml(text: string): IntakeXmlDocument {
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw new Error("XML DTD/entity declarations are not supported")
  return parseXml(text)
}

export const localName = (node: IntakeXmlElement): string => node.localName.split(":").at(-1) ?? node.localName
export const childrenNamed = (node: IntakeXmlElement, name: string): IntakeXmlElement[] => [...node.children].filter((child) => localName(child) === name)
export const childNamed = (node: IntakeXmlElement, name: string): IntakeXmlElement | undefined => childrenNamed(node, name)[0]
export const elementsNamed = (node: IntakeXmlDocument, name: string): IntakeXmlElement[] => [...node.querySelectorAll("*")].filter((child) => localName(child) === name)
