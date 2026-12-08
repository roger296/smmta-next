/**
 * The Delivery costs page: adding, editing and validating weight bands and
 * supplier costs.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BandsTable, SupplierCostsTable, validateBand } from './delivery-costs';
import type { DeliveryBand, SupplierCost } from './api';

const band = (over: Partial<DeliveryBand>): DeliveryBand => ({ id: 'b1', maxWeightKg: '1.000', cost: '3.00', additionalItemCost: null, fulfilmentPolicyId: null, lastError: null, ...over });

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('BandsTable', () => {
  it('adds a band', () => {
    const onSave = vi.fn();
    render(<BandsTable bands={[band({})]} currency="GBP" onSave={onSave} onRemove={() => {}} />);
    fill('Up to (kg)', '2');
    fill('Cost', '4.50');
    fill('Each additional item', '1.00');
    fireEvent.click(screen.getByRole('button', { name: 'Add band' }));
    expect(onSave).toHaveBeenCalledWith({ id: undefined, maxWeightKg: '2', cost: '4.50', additionalItemCost: '1.00' });
  });

  it('edits a band in place', () => {
    const onSave = vi.fn();
    render(<BandsTable bands={[band({ id: 'b9', maxWeightKg: '5.000', cost: '7.00', fulfilmentPolicyId: 'fp' })]} currency="GBP" onSave={onSave} onRemove={() => {}} />);
    expect(screen.getByText('On eBay')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fill('Cost', '7.50');
    fireEvent.click(screen.getByRole('button', { name: 'Save band' }));
    expect(onSave).toHaveBeenCalledWith({ id: 'b9', maxWeightKg: '5', cost: '7.50', additionalItemCost: null });
  });

  it('refuses a duplicate limit, a missing cost and a bad amount, saying why', () => {
    const onSave = vi.fn();
    render(<BandsTable bands={[band({ maxWeightKg: '1.000' })]} currency="GBP" onSave={onSave} onRemove={() => {}} />);
    fill('Up to (kg)', '1');
    fill('Cost', '4.00');
    fireEvent.click(screen.getByRole('button', { name: 'Add band' }));
    expect(screen.getByRole('alert')).toHaveTextContent('already a band up to 1 kg');
    fill('Up to (kg)', '3');
    fill('Cost', '');
    fireEvent.click(screen.getByRole('button', { name: 'Add band' }));
    expect(screen.getByRole('alert')).toHaveTextContent('cost above £0');
    expect(onSave).not.toHaveBeenCalled();
    expect(validateBand({ maxWeightKg: '0', cost: '1', additionalItemCost: '' }, [])).toMatch(/above 0 kg/);
    expect(validateBand({ maxWeightKg: '2', cost: '1', additionalItemCost: 'abc' }, [])).toMatch(/additional/);
  });
});

describe('SupplierCostsTable', () => {
  const sup: SupplierCost = { supplierId: 's1', supplierName: 'Uneek', rowId: null, cost: null, shopCharge: '4.95', dispatchDays: 3, fulfilmentPolicyId: null, lastError: null };

  it('prefills from the shops’ charge and saves it', () => {
    const onSave = vi.fn();
    render(<SupplierCostsTable rows={[sup]} currency="GBP" onSave={onSave} />);
    expect(screen.getByLabelText('Cost per order for Uneek')).toHaveValue('4.95');
    expect(screen.getByText(/from the shops’ charge of £4.95, not saved yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('s1', '4.95');
  });

  it('edits and validates', () => {
    const onSave = vi.fn();
    render(<SupplierCostsTable rows={[{ ...sup, rowId: 'r1', cost: '5.00' }]} currency="GBP" onSave={onSave} />);
    fill('Cost per order for Uneek', '0');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('above £0');
    fill('Cost per order for Uneek', '5.25');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('s1', '5.25');
  });
});
