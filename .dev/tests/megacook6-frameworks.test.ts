// MEGACOOK6 frameworks: new categories logging/storage/sms/analytics/
// errortracking/pdf/image, generated pair coverage, alias-collision
// inventory for the new synonyms, deliberate gaps unmapped (loguru
// factory, azureblob/cloudinary presign+get, posthog page, reactpdf
// page against imperative writers, nodecanvas resize). Alias-level
// only: every rename T1, T1/T2 concept notes surface as fw/note.
// Run: bun test tests/megacook6-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, frameworkAliasCollisions, frameworkPairCoverage,
  getAliasMap, getFramework, listFrameworks, translateFramework,
  validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

describe("megacook6 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 364/3370 before megacook8); coverage generated", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498);
    expect(cov.pairs).toBe(4552);
    expect(cov.base + cov.pairs).toBe(listFrameworks().length);
    expect(cov.derivedPairs).toBe(4554); // + cypress<->playwright x2
    expect(cov.overlaps).toEqual([
      { pair: "cypress->playwright", categories: ["e2e", "testing"] },
      { pair: "playwright->cypress", categories: ["e2e", "testing"] },
    ]);
    expect(cov.derivedPairs - cov.pairs).toBe(cov.overlaps.length);
    expect(Object.keys(cov.categories).length).toBe(64); // was 56 before megacook9
    expect(validateFrameworkRegistry()).toEqual([]);
    expect(FRAMEWORK_GROUPS.logging).toEqual([
      "winston", "pino", "bunyan", "log4js", "loguru", "structlog",
      "zap", "logrus"]);
    expect(cov.categories.logging).toEqual({ members: 8, derivedPairs: 56 });
    expect(cov.categories.storage).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.sms).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.analytics).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.errortracking)
      .toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.pdf).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.image).toEqual({ members: 7, derivedPairs: 42 });
    expect(getFramework("zap").lang).toBe("go");
    expect(getFramework("logrus").lang).toBe("go");
    expect(getFramework("loguru").lang).toBe("python");
    expect(getFramework("boto3").lang).toBe("python");
    expect(getFramework("weasyprint").lang).toBe("python");
    expect(getFramework("pillow").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("winston", "s3")).toBeUndefined();
    expect(getAliasMap("twilio", "sentry")).toBeUndefined();
    expect(getAliasMap("sharp", "jspdf")).toBeUndefined();
    expect(getAliasMap("posthog", "pino")).toBeUndefined();
  });

  test("alias-collision inventory covers new synonyms; all resolve", () => {
    const collisions = frameworkAliasCollisions();
    expect(collisions).toContainEqual(
      { pair: "zap->logrus", target: "New",
        sources: ["NewDevelopment", "NewExample", "NewProduction"] });
    expect(collisions).toContainEqual(
      { pair: "gcs->s3", target: "PutObjectCommand",
        sources: ["bucket.upload", "file.save"] });
    expect(collisions).toContainEqual(
      { pair: "boto3->s3", target: "S3Client",
        sources: ["boto3.client", "boto3.resource"] });
    expect(collisions).toContainEqual(
      { pair: "rollbar->sentry", target: "Sentry.captureException",
        sources: ["rollbar.critical", "rollbar.error"] });
    expect(collisions).toContainEqual(
      { pair: "reactpdf->weasyprint", target: "html.write_pdf",
        sources: ["renderToBuffer", "renderToFile", "renderToStream"] });
    for (const c of collisions) {
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
  });

  test("many-to-one collapse in a new pair is reported, not silent", () => {
    const r = translateFramework(
      `import { Jimp } from "jimp";\nimage.write("a.png");\nimage.writeAsync("b.png");\n`,
      "jimp", "sharp");
    expect(r.code).toContain(`image.toFile("a.png")`);
    expect(r.code).toContain(`image.toFile("b.png")`);
    expect(r.report.entries.some((e) => e.construct === "fw/alias-collision"
      && e.message.includes("image.toFile"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 image save"))).toBe(true);
  });
});

describe("logging: winston/pino/bunyan/log4js/loguru/structlog/zap/logrus", () => {
  test("winston -> pino factory renames with T2 bootstrap note", () => {
    const r = translateFramework(
      `import { createLogger } from "winston";\nconst logger = createLogger();\nlogger.info("hi");\n`,
      "winston", "pino");
    expect(r.code).toContain(`import { pino } from "pino"`);
    expect(r.code).toContain("logger.info");
    expect(notes(r).some((n) => n.startsWith("T2 logger bootstrap"))).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("loguru has no factory; warn is logger.warning; zap/logrus casing", () => {
    // Preconfigured singleton: createLogger has no loguru counterpart.
    expect(getAliasMap("winston", "loguru")?.createLogger).toBeUndefined();
    expect(getAliasMap("winston", "loguru")?.["logger.warn"])
      .toBe("logger.warning");
    expect(getAliasMap("loguru", "winston")?.["logger.success"])
      .toBeUndefined(); // winston has no success level
    expect(getAliasMap("zap", "winston")?.["logger.Info"]).toBe("logger.info");
    expect(getAliasMap("logrus", "zap")?.["log.WithFields"]).toBe("logger.With");
    expect(getAliasMap("structlog", "loguru")?.get_logger).toBeUndefined();
    expect(getAliasMap("pino", "bunyan")?.pino).toBe("createLogger");
  });
});

describe("storage: s3/gcs/azureblob/minio/cloudinary/boto3", () => {
  test("s3 -> gcs client renames; PutObjectCommand specifier unmapped", () => {
    const r = translateFramework(
      `import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";\nconst c = S3Client();\nclient.send(PutObjectCommand({}));\n`,
      "s3", "gcs");
    expect(r.code).toContain(`from "@google-cloud/storage"`);
    expect(r.code).toContain("Storage()");
    expect(r.code).toContain("file.save({})");
    expect(unmapped(r)).toEqual(["PutObjectCommand"]); // dotted target
    expect(notes(r).some((n) => n.startsWith("T2 storage client"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 object put"))).toBe(true);
  });

  test("presign/get gaps: azureblob SAS and cloudinary delivery model", () => {
    expect(getAliasMap("s3", "azureblob")?.getSignedUrl).toBeUndefined();
    expect(getAliasMap("s3", "cloudinary")?.GetObjectCommand).toBeUndefined();
    expect(getAliasMap("cloudinary", "s3")?.["cloudinary.uploader.upload"])
      .toBe("PutObjectCommand");
    expect(getAliasMap("boto3", "minio")?.["s3.generate_presigned_url"])
      .toBe("minioClient.presignedGetObject");
    expect(getAliasMap("minio", "gcs")?.["minioClient.listObjects"])
      .toBe("bucket.getFiles");
  });
});

describe("sms: twilio/vonage/messagebird/plivo/telnyx/sns", () => {
  test("twilio -> vonage send/call rename with T1/T2 notes", () => {
    const r = translateFramework(
      `import { Twilio } from "twilio";\nconst client = Twilio();\nclient.messages.create({});\nclient.calls.create({});\n`,
      "twilio", "vonage");
    expect(r.code).toContain(`import { Vonage } from "@vonage/server-sdk"`);
    expect(r.code).toContain("vonage.sms.send({})");
    expect(notes(r).some((n) => n.startsWith("T1 sms send"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T2 voice call"))).toBe(true);
  });

  test("sns command shape; telnyx has no call name in the table", () => {
    expect(getAliasMap("sns", "twilio")?.PublishCommand)
      .toBe("client.messages.create");
    expect(getAliasMap("twilio", "telnyx")?.["client.calls.create"])
      .toBeUndefined();
    expect(getAliasMap("messagebird", "plivo")?.["messagebird.messages.create"])
      .toBe("client.messages.create");
  });
});

describe("analytics: posthog/mixpanel/amplitude/segment/rudderstack", () => {
  test("posthog -> mixpanel capture renames; featureFlag unmapped", () => {
    const r = translateFramework(
      `import { posthog } from "posthog-js";\nposthog.init("k");\nposthog.capture("e");\nposthog.isFeatureEnabled("f");\n`,
      "posthog", "mixpanel");
    expect(r.code).toContain("mixpanel.init");
    expect(r.code).toContain("mixpanel.track");
    expect(r.code).toContain("posthog.isFeatureEnabled"); // kept verbatim
    expect(notes(r).some((n) => n.startsWith("T2 analytics init"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 analytics track"))).toBe(true);
  });

  test("identify/page/group maps; posthog page gap", () => {
    expect(getAliasMap("segment", "posthog")?.["analytics.page"])
      .toBeUndefined(); // pageview is a captured event in posthog
    expect(getAliasMap("mixpanel", "segment")?.["mixpanel.track_pageview"])
      .toBe("analytics.page");
    expect(getAliasMap("amplitude", "segment")?.track).toBe("analytics.track");
    expect(getAliasMap("rudderstack", "segment")?.["client.identify"])
      .toBe("analytics.identify");
  });
});

describe("errortracking: sentry/bugsnag/rollbar/airbrake/honeybadger", () => {
  test("sentry -> bugsnag capture/user rename with T2 notes", () => {
    const r = translateFramework(
      `import { Sentry } from "@sentry/node";\nSentry.init({});\nSentry.captureException(e);\nSentry.setUser(u);\n`,
      "sentry", "bugsnag");
    expect(r.code).toContain("Bugsnag.start({})");
    expect(r.code).toContain("Bugsnag.notify(e)");
    expect(r.code).toContain("Bugsnag.setUser(u)");
    expect(notes(r).some((n) => n.startsWith("T2 error user context")))
      .toBe(true);
  });

  test("rollbar/airbrake/honeybadger capture maps", () => {
    expect(getAliasMap("rollbar", "airbrake")?.["rollbar.critical"])
      .toBe("notifier.notify");
    expect(getAliasMap("honeybadger", "sentry")?.["Honeybadger.setContext"])
      .toBe("Sentry.setContext");
    expect(getAliasMap("airbrake", "sentry")?.["notifier.addFilter"])
      .toBeUndefined(); // sentry filtering is beforeSend, not in table
  });
});

describe("pdf: jspdf/pdfkit/pdfmake/reactpdf/weasyprint/reportlab", () => {
  test("jspdf -> pdfkit factory renames; save has no pdfkit name", () => {
    const r = translateFramework(
      `import { jsPDF } from "jspdf";\nconst doc = jsPDF();\ndoc.text("hi");\ndoc.save("x.pdf");\n`,
      "jspdf", "pdfkit");
    expect(r.code).toContain(`import { PDFDocument } from "pdfkit"`);
    expect(r.code).toContain(`doc.save("x.pdf")`); // verbatim, not faked
    expect(getAliasMap("jspdf", "pdfkit")?.["doc.save"]).toBeUndefined();
    expect(notes(r).some((n) => n.startsWith("T2 pdf document"))).toBe(true);
  });

  test("reactpdf component model gaps; render bridges only", () => {
    expect(getAliasMap("reactpdf", "jspdf")?.Page).toBeUndefined();
    expect(getAliasMap("reactpdf", "jspdf")?.Text).toBe("doc.text");
    expect(getAliasMap("reactpdf", "weasyprint")?.renderToFile)
      .toBe("html.write_pdf");
    expect(getAliasMap("reportlab", "pdfmake")?.["doc.build"])
      .toBe("pdfDoc.getBuffer");
    expect(getAliasMap("weasyprint", "reportlab")?.HTML)
      .toBe("SimpleDocTemplate");
  });
});

describe("image: sharp/jimp/pillow/nodecanvas/gm", () => {
  test("sharp -> pillow open/save rename with T2/T1 notes", () => {
    const r = translateFramework(
      `import { sharp } from "sharp";\nconst image = sharp("in.png");\nimage.resize(100);\nimage.toFile("out.png");\n`,
      "sharp", "pillow");
    expect(r.code).toContain(`Image.open("in.png")`);
    expect(r.code).toContain(`image.save("out.png")`);
    expect(unmapped(r)).toEqual(["sharp"]); // dotted target specifier
    expect(notes(r).some((n) => n.startsWith("T2 image open"))).toBe(true);
  });

  test("nodecanvas is a drawing surface: resize/format unmapped", () => {
    expect(getAliasMap("sharp", "nodecanvas")?.["image.resize"])
      .toBeUndefined();
    expect(getAliasMap("sharp", "nodecanvas")?.["image.toFormat"])
      .toBeUndefined();
    expect(getAliasMap("nodecanvas", "sharp")?.loadImage).toBe("sharp");
    expect(getAliasMap("gm", "jimp")?.["image.setFormat"]).toBeUndefined();
    expect(getAliasMap("pillow", "sharp")?.["image.crop"])
      .toBe("image.extract");
  });
});
