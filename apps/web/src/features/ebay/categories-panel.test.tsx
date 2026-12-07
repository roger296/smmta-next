import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CategoryList } from './categories-panel';

describe('CategoryList', () => {
  it('shows mapped and unmapped categories with the specifics each needs', () => {
    const onSelect = vi.fn();
    render(
      <CategoryList
        selected={null}
        onSelect={onSelect}
        rows={[
          { categoryId: 'c1', name: 'Tops', parentId: null, productCount: 12, mapping: null },
          { categoryId: 'c2', name: 'Hoodies', parentId: 'c1', productCount: 4, mapping: { ebayCategoryId: '155183', ebayCategoryName: 'Hoodies & Sweatshirts', condition: 'NEW', defaultAspects: {}, sizeMap: {}, sizeAspectName: 'Size', aspectsFetchedAt: null, requiredAspects: ['Brand', 'Size'] } },
        ]}
      />,
    );
    expect(screen.getByText('Not mapped')).toBeInTheDocument();
    expect(screen.getByText('Hoodies & Sweatshirts')).toBeInTheDocument();
    expect(screen.getByText('needs Brand, Size')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Tops'));
    expect(onSelect).toHaveBeenCalledWith('c1');
  });
});
