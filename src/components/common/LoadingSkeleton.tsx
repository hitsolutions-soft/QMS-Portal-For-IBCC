interface SkeletonProps {
  className?: string;
  width?: string;
  height?: string;
  borderRadius?: string;
}

export function Skeleton({
  className = '',
  width = '100%',
  height = '20px',
  borderRadius = '6px',
}: SkeletonProps) {
  return (
    <div
      className={`skeleton-shimmer ${className}`}
      style={{
        width,
        height,
        borderRadius,
      }}
    />
  );
}

export function TableSkeleton({ rows = 5, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <div className="table-skeleton-wrap">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="skeleton-row">
          {Array.from({ length: cols }).map((_, c) => (
            <Skeleton
              key={c}
              height="18px"
              width={c === 0 ? '40%' : c === cols - 1 ? '20%' : '60%'}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
