import { Link } from 'react-router';
import { Compass } from 'lucide-react';
import { Button, Card, EmptyState } from '@/components/ui';

export function NotFoundPage() {
  return (
    <Card>
      <EmptyState
        icon={<Compass className="h-5 w-5" />}
        title="Page not found"
        description="The page you are looking for does not exist on this device."
        action={
          <Link to="/">
            <Button variant="primary" size="sm">Back to dashboard</Button>
          </Link>
        }
      />
    </Card>
  );
}
