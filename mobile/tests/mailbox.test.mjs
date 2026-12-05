import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright";

const origin = "http://localhost:8082";
const mailCapability = "urn:ietf:params:jmap:mail";

test("Camille reads the shared inbox and replies as support", { timeout: 90000 }, async (t) => {
  const browser = process.env.ANDROID_CHROME_CDP
    ? await chromium.connectOverCDP(process.env.ANDROID_CHROME_CDP)
    : await chromium.launch();
  t.after(() => browser.close());
  const context =
    browser.contexts()[0] ??
    (await browser.newContext({ locale: "fr-FR", viewport: { width: 390, height: 844 } }));
  const page = await context.newPage();
  t.after(() => page.close());
  await page.goto(origin);
  const popup = context.waitForEvent("page");
  await page.getByRole("button", { name: "Se connecter" }).click();
  const provider = await popup;
  await provider.locator("input[name=username]").fill("camille");
  await provider.locator("input[type=password]").fill("amana-dev");
  const sessionResponse = page.waitForResponse((r) => r.url().endsWith("/jmap/session"));
  await provider.locator("input[type=password]").press("Enter");
  const response = await sessionResponse;
  assert.equal(response.status(), 200);
  const session = await response.json();
  const authorization = await response.request().headerValue("authorization");
  const own = session.primaryAccounts[mailCapability];
  const support = Object.keys(session.accounts).find(
    (id) => session.accounts[id].name === "support@amana.test",
  );
  assert.ok(support);
  const subject = "Expo mobile " + randomUUID();

  async function jmap(accountId, method, args) {
    const res = await fetch(origin + "/jmap/", {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", mailCapability],
        methodCalls: [[method, { accountId, ...args }, "r"]],
      }),
    });
    const [[name, result]] = (await res.json()).methodResponses;
    assert.equal(name, method);
    return result;
  }

  try {
    const folders = await jmap(support, "Mailbox/query", { filter: { role: "inbox" } });
    const received = await jmap(support, "Email/set", {
      create: {
        message: {
          mailboxIds: { [folders.ids[0]]: true },
          subject,
          messageId: [randomUUID() + "@amana.test"],
          from: [{ email: "hugo@amana.test" }],
          replyTo: [{ email: "camille@amana.test" }],
          to: [{ email: "support@amana.test" }],
          textBody: [{ partId: "body", type: "text/plain" }],
          bodyValues: { body: { value: "Bonjour au support." } },
        },
      },
    });
    assert.ok(received.created?.message);
    await page.getByRole("button", { name: /Changer de boîte.*camille@amana.test/ }).waitFor();
    await page.getByRole("heading", { name: "Boîte de réception" }).waitFor();
    await page.getByRole("button", { name: /Changer de boîte/ }).click();
    await page.getByRole("button", { name: /Boîte partagée.*support@amana.test/ }).click();
    await page.getByText(subject, { exact: true }).click();
    await page.getByText("Bonjour au support.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Répondre", exact: true }).click();
    await page.getByText("support@amana.test", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("textbox", { name: "Destinataires" }).inputValue(), "camille@amana.test");
    const message = page.getByRole("textbox", { name: "Message" });
    const quoted = await message.inputValue();
    assert.match(quoted, /hugo@amana.test a écrit :\n> Bonjour au support\.$/);
    await message.fill("Réponse de l’équipe." + quoted);
    await page.getByRole("button", { name: "Envoyer", exact: true }).click();
    await page.getByText("Message envoyé.", { exact: true }).waitFor();

    const deadline = Date.now() + 20000;
    let ids = [];
    while (!ids.length && Date.now() < deadline) {
      ids = (await jmap(own, "Email/query", { filter: { subject } })).ids;
      if (!ids.length) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.equal(ids.length, 1, "The reply arrived in Camille's inbox");
    const {
      list: [reply],
    } = await jmap(own, "Email/get", {
      ids,
      properties: ["from", "to", "subject", "inReplyTo", "bodyValues", "textBody"],
      fetchTextBodyValues: true,
    });
    assert.equal(reply.from[0].email, "support@amana.test");
    assert.equal(reply.to[0].email, "camille@amana.test");
    assert.equal(reply.subject, "Re: " + subject);
    assert.ok(reply.inReplyTo?.length);
    const text = reply.bodyValues[reply.textBody[0].partId].value;
    assert.match(text, /^Réponse de l’équipe\.\n\nLe .*, hugo@amana.test a écrit :\n> Bonjour au support\./);
    const {
      list: [original],
    } = await jmap(support, "Email/get", { ids: [received.created.message.id], properties: ["keywords"] });
    assert.equal(original.keywords.$answered, true, "The original is marked as answered");
    await page.getByRole("button", { name: "Réception", exact: true }).click();
    await page.getByRole("button", { name: /Changer de boîte/ }).click();
    await page.getByRole("button", { name: "Se déconnecter" }).click();
    await page.getByRole("button", { name: "Se connecter" }).waitFor();
  } finally {
    for (const id of [support, own]) {
      const { ids } = await jmap(id, "Email/query", { filter: { subject } });
      if (ids.length) await jmap(id, "Email/set", { destroy: ids });
    }
  }
});
