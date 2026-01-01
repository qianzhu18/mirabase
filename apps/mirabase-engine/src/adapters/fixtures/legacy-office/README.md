# Synthetic legacy Office fixtures

These files contain only short, authored test sentences; no user documents or
third-party document samples were used. `generate.py` creates minimal ODF seed
packages, converts them to DOCX/XLSX/PPTX using LibreOffice, then exports the
seven legacy/ODF fixture files from those OOXML documents.

Generated with LibreOfficeDev 26.8.0.0.alpha0
(`2c87e51eeaa2b413ff4ae097b2705eea1995d8e5`) on macOS arm64. The fixtures are
read by whatever LibreOffice `soffice` resolves to at test time, so run the
integration test (below) against the LibreOffice build you deploy with before
enabling `MIRABASE_LEGACY_OFFICE_ENABLED` there.

| File | Bytes | Expected text |
|---|---:|---|
| writer.doc | 9,216 | Mirabase legacy writer fixture |
| writer.rtf | 3,425 | Mirabase legacy writer fixture |
| writer.odt | 7,310 | Mirabase legacy writer fixture |
| calc.xls | 5,632 | Mirabase legacy calc fixture |
| calc.ods | 7,813 | Mirabase legacy calc fixture |
| impress.ppt | 12,800 | Mirabase legacy impress fixture |
| impress.odp | 10,011 | Mirabase legacy impress fixture |

LibreOffice's binary PPT exporter writes a ~440 KiB thumbnail even with
`GenerateThumbnail=false`. The generator replaces only that optional
`SummaryInformation` property set with a valid empty property set and repacks
the CFB container. Every presentation content stream is preserved verbatim.
The compacted file was then converted and its text checked by the integration
test. Generation timestamps and package bytes may vary; extracted text is the
stable assertion.

Regenerate from the repository root (requires Python 3 and `soffice` on PATH):

```sh
python3 apps/mirabase-engine/src/adapters/fixtures/legacy-office/generate.py
```

Run `src/adapters/legacy-office.integration.test.ts` with the engine's Vitest
runner. It skips with an explicit message only when `soffice` is absent from
PATH. A present but broken installation fails. All seven fixtures
were tested through `parseOfficeFile` with `MIRABASE_LEGACY_OFFICE_ENABLED=1`;
the original input buffers were unchanged.

No valid iWork fixture was available. MIME/extension dispatch is unit-tested;
Pages, Numbers and Keynote still need real-file conversion checks.
