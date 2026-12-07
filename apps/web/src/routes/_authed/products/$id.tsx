import * as React from 'react';
import { createFileRoute, Link, useNavigate, useParams } from '@tanstack/react-router';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ProductForm, productToFormValues } from '@/features/products/product-form';
import { ProductImagesTab, ProductStockTab } from '@/features/products/product-tabs';
import { StorefrontTab } from '@/features/products/storefront-tab';
import { ChannelsTab } from '@/features/channels/channels-tab';
import { SupplierMappingsTab } from '@/features/suppliers-dropship/supplier-mappings-tab';
import { EbayProductPanel } from '@/features/ebay/product-panel';
import {
  useDeleteProduct,
  useProduct,
  useUpdateProduct,
} from '@/features/products/use-products';
import { useToast } from '@/hooks/use-toast';
import { ArrowLeft, Copy, Trash2 } from 'lucide-react';

export const Route = createFileRoute('/_authed/products/$id')({
  component: ProductDetailPage,
});

function ProductDetailPage() {
  const { id } = useParams({ from: '/_authed/products/$id' });
  const navigate = useNavigate();
  const { toast } = useToast();
  const { data, isLoading, isError, error } = useProduct(id);
  const updateMutation = useUpdateProduct();
  const deleteMutation = useDeleteProduct();
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  if (isLoading) return <Skeleton className="h-96 w-full" />;
  if (isError || !data) {
    return (
      <Card>
        <CardContent className="p-6" role="alert">
          <p className="text-sm text-[var(--color-destructive)]">
            Failed to load: {error instanceof Error ? error.message : 'Not found'}
          </p>
          <Button variant="outline" className="mt-4" asChild>
            <Link to="/products">
              <ArrowLeft className="h-4 w-4" /> Back
            </Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link
            to="/products"
            className="mb-2 inline-flex items-center text-sm text-[var(--color-muted-foreground)] hover:underline"
          >
            <ArrowLeft className="mr-1 h-3 w-3" />
            Products
          </Link>
          <h1 className="text-2xl font-semibold">{data.name}</h1>
          {data.stockCode && (
            <p className="text-sm text-[var(--color-muted-foreground)]">SKU: {data.stockCode}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* Carries only the source id. The new page reads the product itself,
              so the copied values are whatever is saved now — not a snapshot
              serialised into the URL that could go stale or exceed its limits. */}
          <Button variant="outline" size="sm" asChild>
            <Link to="/products/new" search={{ duplicateFrom: data.id }}>
              <Copy className="h-4 w-4" />
              Duplicate product
            </Link>
          </Button>
          <Button variant="destructive" size="sm" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="h-4 w-4" />
            Delete
          </Button>
        </div>
      </div>

      <Tabs defaultValue="general">
        <TabsList>
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="storefront">Storefront</TabsTrigger>
          <TabsTrigger value="channels">Channels</TabsTrigger>
          <TabsTrigger value="suppliers">Suppliers</TabsTrigger>
          <TabsTrigger value="images">Images</TabsTrigger>
          <TabsTrigger value="stock">Stock</TabsTrigger>
          <TabsTrigger value="ebay">eBay</TabsTrigger>
        </TabsList>
        <TabsContent value="general">
          <Card>
            <CardHeader>
              <CardTitle>Edit product</CardTitle>
            </CardHeader>
            <CardContent>
              <ProductForm
                defaultValues={productToFormValues(data)}
                submitLabel="Save changes"
                onSubmit={async (v) => {
                  try {
                    await updateMutation.mutateAsync({ id: data.id, input: v });
                    toast({ title: 'Product updated' });
                  } catch (err) {
                    toast({
                      variant: 'destructive',
                      title: 'Update failed',
                      description: err instanceof Error ? err.message : 'Unknown error',
                    });
                  }
                }}
              />
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="storefront">
          <StorefrontTab product={data} />
        </TabsContent>
        <TabsContent value="channels">
          <ChannelsTab productId={data.id} basePriceGbp={data.minSellingPrice ?? null} />
        </TabsContent>
        <TabsContent value="suppliers">
          <SupplierMappingsTab productId={data.id} />
        </TabsContent>
        <TabsContent value="images">
          <ProductImagesTab productId={data.id} />
        </TabsContent>
        <TabsContent value="ebay">
          <EbayProductPanel productId={data.id} />
        </TabsContent>
        <TabsContent value="stock">
          <ProductStockTab productId={data.id} />
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${data.name}?`}
        description="This action cannot be undone."
        destructive
        confirmLabel="Delete product"
        onConfirm={async () => {
          try {
            await deleteMutation.mutateAsync(data.id);
            toast({ title: 'Product deleted' });
            navigate({ to: '/products' });
          } catch (err) {
            toast({
              variant: 'destructive',
              title: 'Delete failed',
              description: err instanceof Error ? err.message : 'Unknown error',
            });
          }
        }}
      />
    </div>
  );
}
