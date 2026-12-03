import { notFound } from "next/navigation";
import { ContactReviewRecord } from "@/features/admin-seller-contact-requests/ContactReviewRecord";
import { contactRequestId, contactReviewQuery, contactReviewRoute } from "@/features/admin-seller-contact-requests/contact-review-contract";
import { contactReviewHref } from "@/features/admin-seller-contact-requests/contact-review-presentation";

export default async function ContactReviewDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, rawQuery] = await Promise.all([params, searchParams]);
  if (!contactRequestId.safeParse(id).success) notFound();
  const query = contactReviewQuery.safeParse(rawQuery);
  const back = query.success ? contactReviewHref(query.data.status, query.data.page) : contactReviewRoute;
  // Keep protected contact values out of prefetched or restored navigation payloads.
  return <ContactReviewRecord key={id} id={id} back={back} />;
}
