import { expect, test } from "@playwright/test";
import { resetApiClientSecurityStateForTests } from "../src/services/api";
import { sellerContactRequestsApi } from "../src/services/seller-contact-requests";

const version = "2026-11-28T15:00:00.000Z";
const approvedContacts = { businessEmail: "approved@example.test", businessPhone: null };
const proposedContacts = { businessEmail: "proposed@example.test", businessPhone: null };
const context = { applicationVersion: version, approvedContacts };
const request = {
  id: "127a28a9-2a52-4bcd-a25a-d29dfdb85cf0",
  status: "PENDING",
  createdAt: version,
  version,
  reviewedAt: null,
  baseContacts: approvedContacts,
  proposedContacts,
};
const page = {
  ...context,
  requests: [request],
  pagination: { page: 1, limit: 20, hasNextPage: false },
};
const success = (data: unknown, status = 200) => Response.json({ status: "success", data }, { status });
const input = { expectedApplicationVersion: version, businessEmail: proposedContacts.businessEmail };

async function withFetch<T>(handler: (req: Request) => Response | Promise<Response>, run: () => Promise<T>) {
  const original = globalThis.fetch;
  resetApiClientSecurityStateForTests();
  globalThis.fetch = (url, init) => Promise.resolve(handler(new Request(url, init)));
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
    resetApiClientSecurityStateForTests();
  }
}

test("reads only approved contacts and the requested review page with no store cache", async () => {
  await withFetch((req) => {
    const url = new URL(req.url);
    expect(req.method).toBe("GET");
    expect(url.pathname).toMatch(/\/vendor\/settings\/me\/business-contact-requests$/);
    expect([...url.searchParams]).toEqual([["page", "1"], ["limit", "20"]]);
    expect(req.cache).toBe("no-store");
    return success(page);
  }, async () => expect(await sellerContactRequestsApi.list(1)).toEqual(page));
});

test("rejects private fields, duplicate rows, and contradictory scope", async () => {
  const wrongPages = [
    { ...page, requests: [{ ...request, privateEmail: "private@example.test" }] },
    { ...page, requests: [request, request] },
    { ...page, requests: [{ ...request, status: "APPROVED" }] },
    { ...page, pagination: { ...page.pagination, page: 2 } },
    { ...page, pagination: { ...page.pagination, hasNextPage: true } },
  ];
  for (const invalid of wrongPages) {
    await withFetch(() => success(invalid), () =>
      expect(sellerContactRequestsApi.list(1)).rejects.toThrow("could not be verified"));
  }
});

test("sends only the confirmed contact change and does not replay on an uncertain outcome", async () => {
  const writes: Request[] = [];
  await withFetch(async (req) => {
    if (req.method === "GET") return Response.json({ csrfToken: "fixture-token" });
    writes.push(req);
    expect(req.method).toBe("POST");
    expect(req.headers.get("x-csrf-token")).toBe("fixture-token");
    expect(await req.json()).toEqual(input);
    return Response.json({ status: "fail", message: "unknown outcome" }, { status: 502 });
  }, () => {
    const widerInput = { ...input, businessEmail: "  Proposed@Example.Test  ", userId: "not-a-wire-field" };
    return expect(sellerContactRequestsApi.submit(widerInput)).rejects.toMatchObject({ status: 502 });
  });
  expect(writes).toHaveLength(1);
});

test("requires acknowledged pending state for the expected application version", async () => {
  const data = { ...context, request };
  for (const response of [
    data,
    { ...data, applicationVersion: "2026-11-28T16:00:00.000Z" },
    { ...data, request: { ...request, proposedContacts: { ...proposedContacts, businessPhone: "+260971234567" } } },
  ]) {
    await withFetch(
      (req) => req.method === "GET" ? Response.json({ csrfToken: "fixture-token" }) : success(response, 201),
      async () => {
        const submit = sellerContactRequestsApi.submit(input);
        if (response === data) expect(await submit).toEqual(data);
        else await expect(submit).rejects.toThrow("could not be verified");
      },
    );
  }
});

for (const outcome of [
  { status: 401, message: "Auth token expired" },
  { status: 403, message: "Invalid CSRF token" },
]) {
  test(`does not refresh or replay a contact submission after ${outcome.status}`, async () => {
    const methods: string[] = [];
    await withFetch((req) => {
      methods.push(req.method);
      return req.method === "GET"
        ? Response.json({ csrfToken: "fixture-token" })
        : Response.json({ status: "fail", message: outcome.message }, { status: outcome.status });
    }, () => expect(sellerContactRequestsApi.submit(input)).rejects.toMatchObject({ status: outcome.status }));
    expect(methods).toEqual(["GET", "POST"]);
  });
}
