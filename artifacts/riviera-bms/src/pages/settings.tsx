import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState, useEffect } from "react";
import { invalidateFinancial, invalidateApiPaths } from "@/lib/invalidate";
import { useGetSettings, useUpdateSettings, useGetExchangeRates, useUpdateExchangeRates, useListUsers, useCreateUser, useUpdateUser, useDeleteUser } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Plus, Pencil, Trash2, Settings as SettingsIcon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";

const emptyUserForm = { username: "", name: "", password: "", role: "viewer" };

export default function Settings() {
  const { canWrite, canManageUsers, user } = usePermissions();
  usePermissionEffect(() => { if (!canManageUsers) { setUserOpen(false); } }, [canManageUsers]);
  const { data: settings } = useGetSettings();
  const { data: rates } = useGetExchangeRates();
  const { data: users = [] } = useListUsers();
  const updateSettings = useUpdateSettings();
  const updateRates = useUpdateExchangeRates();
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const deleteUser = useDeleteUser();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [settingsForm, setSettingsForm] = useState({ buildingName: "", buildingAddress: "", defaultCurrency: "ILS", phone: "", email: "", taxNumber: "" });
  const [ratesForm, setRatesForm] = useState({ usdToILS: "3.70", jodToILS: "5.22" });
  const [userOpen, setUserOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<number | null>(null);
  const [userForm, setUserForm] = useState({ ...emptyUserForm });

  useEffect(() => {
    if (settings) {
      setSettingsForm({
        buildingName: (settings as any).buildingName ?? "",
        buildingAddress: (settings as any).buildingAddress ?? "",
        defaultCurrency: (settings as any).defaultCurrency ?? "ILS",
        phone: (settings as any).phone ?? "",
        email: (settings as any).email ?? "",
        taxNumber: (settings as any).taxNumber ?? "",
      });
    }
  }, [settings]);

  useEffect(() => {
    if (rates) setRatesForm({ usdToILS: String((rates as any).usdToILS), jodToILS: String((rates as any).jodToILS) });
  }, [rates]);

  const saveSettings = async () => {
    if (!canWrite) return;
    try {
      await updateSettings.mutateAsync({ data: settingsForm as any });
      await Promise.all([invalidateApiPaths(qc, ["/api/settings"]), invalidateFinancial(qc)]);
      toast({ title: "تم حفظ الإعدادات" });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  const saveRates = async () => {
    if (!canWrite) return;
    try {
      await updateRates.mutateAsync({ data: { usdToILS: Number(ratesForm.usdToILS), jodToILS: Number(ratesForm.jodToILS) } });
      await Promise.all([invalidateApiPaths(qc, ["/api/settings/exchange-rates", "/api/audit-log"]), invalidateFinancial(qc)]);
      toast({ title: "تم تحديث أسعار الصرف" });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  const openNewUser = () => { setEditingUser(null); setUserForm({ ...emptyUserForm }); setUserOpen(true); };
  const openEditUser = (u: any) => {
    setEditingUser(u.id);
    setUserForm({ username: u.username, name: u.name, password: "", role: u.role });
    setUserOpen(true);
  };

  const saveUser = async () => {
    if (!canManageUsers) return;
    try {
      if (editingUser) {
        const payload: any = { name: userForm.name, role: userForm.role };
        if (userForm.password) payload.password = userForm.password;
        await updateUser.mutateAsync({ id: editingUser, data: payload });
        toast({ title: "تم التحديث" });
      } else {
        await createUser.mutateAsync({ data: userForm as any });
        toast({ title: "تمت الإضافة" });
      }
      await invalidateApiPaths(qc, ["/api/settings/users", "/api/audit-log", "/api/auth/me"]);
      setUserOpen(false);
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  const deleteUserHandler = async (id: number) => {
    if (!canManageUsers) return;
    if (!confirm("هل أنت متأكد من حذف هذا المستخدم؟")) return;
    try {
      await deleteUser.mutateAsync({ id });
      await invalidateApiPaths(qc, ["/api/settings/users", "/api/audit-log", "/api/auth/me"]);
      toast({ title: "تم الحذف" });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
  };

  const roleLabels: Record<string, string> = { admin: "مدير", manager: "مشرف", viewer: "مشاهد" };

  return (
    <div className="space-y-6">
      <div><h1 className="text-2xl font-extrabold tracking-tight flex items-center gap-2"><SettingsIcon size={28} />الإعدادات</h1><p className="text-muted-foreground mt-1 text-[12.5px]">إعدادات النظام والمستخدمين</p></div>

      {/* Building Settings */}
      <Card>
        <CardHeader><CardTitle>بيانات العمارة</CardTitle></CardHeader>
        <CardContent>
          <div className="grid gap-2.5 md:grid-cols-2">
            <div><Label htmlFor="settings-buildingName">اسم العمارة</Label><Input id="settings-buildingName" disabled={!canWrite} value={settingsForm.buildingName} onChange={e => setSettingsForm(f => ({ ...f, buildingName: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="settings-buildingAddress">العنوان</Label><Input id="settings-buildingAddress" disabled={!canWrite} value={settingsForm.buildingAddress} onChange={e => setSettingsForm(f => ({ ...f, buildingAddress: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="settings-phone">رقم الهاتف</Label><Input id="settings-phone" disabled={!canWrite} value={settingsForm.phone} onChange={e => setSettingsForm(f => ({ ...f, phone: e.target.value }))} className="mt-1 ltr-nums" /></div>
            <div><Label htmlFor="settings-email">البريد الإلكتروني</Label><Input id="settings-email" disabled={!canWrite} value={settingsForm.email} onChange={e => setSettingsForm(f => ({ ...f, email: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="settings-taxNumber">الرقم الضريبي</Label><Input id="settings-taxNumber" disabled={!canWrite} value={settingsForm.taxNumber} onChange={e => setSettingsForm(f => ({ ...f, taxNumber: e.target.value }))} className="mt-1 ltr-nums" /></div>
            <div>
              <Label>العملة الافتراضية</Label>
              <Select disabled={!canWrite} value={settingsForm.defaultCurrency} onValueChange={v => setSettingsForm(f => ({ ...f, defaultCurrency: v }))}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="ILS">₪ ILS</SelectItem><SelectItem value="USD">$ USD</SelectItem><SelectItem value="JOD">JD JOD</SelectItem></SelectContent>
              </Select>
            </div>
          </div>
          <PermissionButton onClick={saveSettings} className="mt-4" disabled={updateSettings.isPending}>{updateSettings.isPending ? "جارٍ الحفظ…" : "حفظ الإعدادات"}</PermissionButton>
        </CardContent>
      </Card>

      {/* Exchange Rates */}
      <Card>
        <CardHeader><CardTitle>أسعار الصرف</CardTitle></CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-3 leading-relaxed">
            يُجلب سعر الصرف تلقائياً من مصدر مباشر ويُحدَّث دورياً. القيم أدناه تُستخدم كسعر
            احتياطي يظهر فقط عند تعذّر الجلب التلقائي.
          </p>
          <div className="grid gap-2.5 md:grid-cols-2 max-w-md">
            <div><Label htmlFor="settings-usdToILS">دولار أمريكي → شيقل</Label><Input id="settings-usdToILS" disabled={!canWrite} type="number" step="0.001" value={ratesForm.usdToILS} onChange={e => setRatesForm(f => ({ ...f, usdToILS: e.target.value }))} className="mt-1 ltr-nums" /></div>
            <div><Label htmlFor="settings-jodToILS">دينار أردني → شيقل</Label><Input id="settings-jodToILS" disabled={!canWrite} type="number" step="0.001" value={ratesForm.jodToILS} onChange={e => setRatesForm(f => ({ ...f, jodToILS: e.target.value }))} className="mt-1 ltr-nums" /></div>
          </div>
          <PermissionButton onClick={saveRates} className="mt-4" disabled={updateRates.isPending}>{updateRates.isPending ? "جارٍ التحديث…" : "تحديث الأسعار"}</PermissionButton>
        </CardContent>
      </Card>

      {/* Users */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>المستخدمون</CardTitle>
          <PermissionButton permission="users" size="sm" onClick={openNewUser} className="flex items-center gap-1"><Plus size={14} />إضافة مستخدم</PermissionButton>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="rv-center">اسم المستخدم</TableHead>
                <TableHead>الاسم</TableHead>
                <TableHead className="rv-center">الدور</TableHead>
                <TableHead className="rv-center">إجراءات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(users as any[]).map((u: any) => (
                <TableRow key={u.id}>
                  <TableCell className="font-mono ltr-nums">{u.username}</TableCell>
                  <TableCell>{u.name}</TableCell>
                  <TableCell className="rv-center"><Badge variant={u.role === "admin" ? "default" : u.role === "manager" ? "secondary" : "outline"}>{roleLabels[u.role] ?? u.role}</Badge></TableCell>
                  <TableCell className="rv-center">
                    <div className="flex justify-center gap-1">
                      <PermissionButton permission="users" size="icon" variant="ghost" aria-label="تعديل المستخدم" title="تعديل المستخدم" onClick={() => openEditUser(u)}><Pencil size={16} aria-hidden="true" /></PermissionButton>
                      <PermissionButton permission="users" disabled={u.id===user?.id} size="icon" variant="ghost" className="text-destructive" aria-label="حذف المستخدم" title="حذف المستخدم" onClick={() => deleteUserHandler(u.id)}><Trash2 size={16} aria-hidden="true" /></PermissionButton>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={canManageUsers && (userOpen)} onOpenChange={setUserOpen}>
        <DialogContent className="sm:max-w-[480px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>{editingUser ? "تعديل مستخدم" : "إضافة مستخدم"}</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div><Label>اسم المستخدم *</Label><Input value={userForm.username} onChange={e => setUserForm(f => ({ ...f, username: e.target.value }))} disabled={!!editingUser} className="mt-1 ltr-nums" /></div>
            <div><Label>الاسم الكامل *</Label><Input value={userForm.name} onChange={e => setUserForm(f => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
            <div><Label>{editingUser ? "كلمة المرور الجديدة" : "كلمة المرور *"}</Label><Input type="password" value={userForm.password} onChange={e => setUserForm(f => ({ ...f, password: e.target.value }))} className="mt-1" /></div>
            <div>
              <Label>الدور *</Label>
              <Select value={userForm.role} onValueChange={v => setUserForm(f => ({ ...f, role: v }))}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="admin">مدير</SelectItem><SelectItem value="manager">مشرف</SelectItem><SelectItem value="viewer">مشاهد</SelectItem></SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton permission="users" onClick={saveUser} disabled={createUser.isPending || updateUser.isPending}>{createUser.isPending || updateUser.isPending ? "جارٍ التنفيذ…" : editingUser ? "حفظ" : "إضافة"}</PermissionButton>
            <Button variant="outline" onClick={() => setUserOpen(false)}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
