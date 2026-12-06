import { Link, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";

const NotFound = () => {
  const location = useLocation();
  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <section className="text-center">
        <h1 className="text-5xl font-bold">404</h1>
        <p className="mt-3 text-muted-foreground">
          Nothing lives at <code className="rounded bg-muted px-1.5 py-0.5">{location.pathname}</code>.
        </p>
        <Button asChild className="mt-6">
          <Link to="/">Go home</Link>
        </Button>
      </section>
    </main>
  );
};

export default NotFound;
