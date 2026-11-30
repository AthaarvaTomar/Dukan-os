import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { fetchMyBusinessId } from "@/lib/db/queries";
import { getSafeRedirectPath } from "@/lib/supabase/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";

function resolveRedirectOrigin(request: Request, fallbackOrigin: string): string {
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (process.env.NODE_ENV !== "development" && forwardedHost) {
    const proto = request.headers.get("x-forwarded-proto") ?? "https";
    return `${proto}://${forwardedHost}`;
  }
  return fallbackOrigin;
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const authError = searchParams.get("error_description") ?? searchParams.get("error");
  let destination = getSafeRedirectPath(searchParams.get("next"));
  const baseOrigin = resolveRedirectOrigin(request, origin);

  if (authError) {
    return NextResponse.redirect(`${baseOrigin}/login?error=${encodeURIComponent(authError)}`);
  }

  try {
    const supabase = await createSupabaseServerClient();
    let verified = false;

    if (code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) {
        return NextResponse.redirect(`${baseOrigin}/login?error=${encodeURIComponent(error.message)}`);
      }
      verified = true;
    } else if (tokenHash && type) {
      const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
      if (error) {
        return NextResponse.redirect(`${baseOrigin}/login?error=${encodeURIComponent(error.message)}`);
      }
      verified = true;
    }

    if (verified) {
      if (type === "recovery" && destination === "/") {
        destination = "/reset-password";
      } else if (destination !== "/reset-password") {
        try {
          const existingBusinessId = await fetchMyBusinessId(supabase);
          if (!existingBusinessId) {
            const {
              data: { user },
            } = await supabase.auth.getUser();
            const pendingShopName = (user?.user_metadata?.shop_name as string | undefined)?.trim();
            if (pendingShopName) {
              const { error: createErr } = await supabase.rpc("create_business_for_owner", {
                p_name: pendingShopName,
              });
              if (!createErr && destination === "/onboarding") {
                destination = "/";
              }
            }
          } else if (destination === "/onboarding") {
            destination = "/";
          }
        } catch {
          // Proceed to destination (/onboarding will handle setup if needed)
        }
      }
      return NextResponse.redirect(`${baseOrigin}${destination}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Authentication callback failed.";
    return NextResponse.redirect(`${baseOrigin}/login?error=${encodeURIComponent(message)}`);
  }

  return NextResponse.redirect(
    `${baseOrigin}/login?error=${encodeURIComponent("Confirmation link was missing or expired. Please sign in or request a new link.")}`,
  );
}
