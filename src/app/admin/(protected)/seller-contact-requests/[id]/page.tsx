import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { readContactReviewDetail } from "@/services/admin/seller-contact-review-server";
import { ContactReviewDetail } from "@/features/admin-seller-contact-requests/ContactReviewDetail";
import { contactReviewQuery, contactReviewRoute } from "@/features/admin-seller-contact-requests/contact-review-contract";
import { contactReviewHref } from "@/features/admin-seller-contact-requests/contact-review-presentation";

export default async function ContactReviewDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, rawQuery] = await Promise.all([params, searchParams]);
  const query = contactReviewQuery.safeParse(rawQuery);
  const back = query.success ? contactReviewHref(query.data.status, query.data.page) : contactReviewRoute;
  const result = await readContactReviewDetail(id);
  if (result.kind === "signedOut") redirect("/admin/login");
  if (result.kind === "denied" || result.kind === "missing") notFound();
  if (result.kind === "ready") return <ContactReviewDetail request={result.value.data.request} back={back} />;
  return (
    <section className="space-y-3">
      <h1 className="text-2xl font-bold">Business Contact Request</h1>
      <p role="alert">The request could not be loaded.</p>
      <Link href={back} prefetch={false} className="underline">Back to requests</Link>
    </section>
  );
}
