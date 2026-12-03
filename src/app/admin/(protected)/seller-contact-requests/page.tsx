import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { readContactReviewQueue } from "@/services/admin/seller-contact-review-server";
import { ContactReviewQueue } from "@/features/admin-seller-contact-requests/ContactReviewQueue";
import { contactReviewQuery, contactReviewRoute } from "@/features/admin-seller-contact-requests/contact-review-contract";

export default async function ContactReviewPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = contactReviewQuery.safeParse(await searchParams);
  if (!query.success) redirect(contactReviewRoute);
  const result = await readContactReviewQueue(query.data.status, query.data.page);
  if (result.kind === "signedOut") redirect("/admin/login");
  if (result.kind === "denied" || result.kind === "missing") notFound();
  return (
    <section className="min-w-0 space-y-5">
      <h1 className="text-2xl font-bold">Business Contact Requests</h1>
      {result.kind === "ready" ? <ContactReviewQueue data={result.value.data} status={query.data.status} /> : (
        <p role="alert" className="text-sm">Requests could not be loaded. <Link href={contactReviewRoute} prefetch={false} className="underline">Return to the queue</Link></p>
      )}
    </section>
  );
}
