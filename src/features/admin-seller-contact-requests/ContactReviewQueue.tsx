"use client";

import Link from "next/link";
import type { z } from "zod";
import { rememberListScroll, useListScrollRestoration } from "@/hooks/use-list-scroll-restoration";
import { contactReviewStatus, type contactReviewQueueResponse, type ContactReviewStatus } from "./contact-review-contract";
import { contactReviewHref, contactReviewLabels, formatContactReviewDate } from "./contact-review-presentation";

export function ContactReviewQueue({ data, status }: {
  data: z.output<typeof contactReviewQueueResponse>["data"];
  status: ContactReviewStatus;
}) {
  const { page, hasNextPage } = data.pagination;
  const queueHref = contactReviewHref(status, page);
  useListScrollRestoration(queueHref, true);

  return (
    <>
      <nav aria-label="Request statuses" className="flex flex-wrap gap-2">
        {contactReviewStatus.options.map((option) => (
          <Link key={option} href={contactReviewHref(option)} prefetch={false}
            className="rounded-md border px-3 py-2 text-sm aria-[current=page]:bg-zinc-900 aria-[current=page]:text-white"
            aria-current={option === status ? "page" : undefined}>{contactReviewLabels[option]}</Link>
        ))}
      </nav>
      {data.requests.length === 0 ? <p className="py-6 text-sm">No requests on this page.</p> : (
        <ul className="divide-y border-y">
          {data.requests.map((request) => (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3 text-sm">
              <div className="min-w-0">
                <p className="font-medium">Request {request.id.slice(0, 8)}</p>
                <time dateTime={request.createdAt}>{formatContactReviewDate(request.createdAt)}</time>
              </div>
              <Link href={contactReviewHref(status, page, request.id)} prefetch={false}
                onClick={() => rememberListScroll(queueHref)} className="rounded-md border px-3 py-2 font-medium">
                {status === "PENDING" ? "Review" : "View"}<span className="sr-only"> request {request.id.slice(0, 8)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <nav aria-label="Request pages" className="flex flex-wrap items-center gap-4 text-sm">
        {page > 1 && <Link href={contactReviewHref(status, page - 1)} prefetch={false} className="underline">Previous</Link>}
        <span>Page {page}</span>
        {hasNextPage && page < 10_000 && <Link href={contactReviewHref(status, page + 1)} prefetch={false} className="underline">Next</Link>}
      </nav>
    </>
  );
}
